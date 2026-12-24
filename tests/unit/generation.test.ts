import { describe, expect, it } from "vitest";
import {
  DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT,
  providerProfileInputSchema,
  providerProfileUpdateSchema,
  providerTextRequestSchema,
  generationRequestSchema,
  generationJobSnapshotSchema,
  generationStreamSnapshotSchema,
  illustrationConfigSchema,
  illustrationGenerationRequestSchema,
  illustrationSegmentRequestSchema,
  sogniIllustrationProviderConfigSchema,
  sogniSdkIllustrationProviderConfigSchema,
  worldCoverRequestSchema
} from "../../packages/contracts/src/generation.js";
import {
  projectSafeGenerationDiagnostic,
  safeGenerationDiagnosticSchema,
  storyPromptProtocolIdentity,
  storyTurnOutputHistoricalSchema,
  storyTurnOutputSchema
} from "../../packages/contracts/src/story-prompt.js";

describe("generation contracts", () => {
  it("requires operation-matched replacement provenance in stream snapshots", () => {
    const common = {
      id: "11111111-1111-4111-8111-111111111111",
      campaignId: "22222222-2222-4222-8222-222222222222",
      expectedTurnNumber: 2,
      status: "generating" as const,
      action: "Open the gate",
      attempts: 1,
      partialNarration: null,
      errorCode: null,
      errorMessage: null,
      resultTurnId: null
    };

    expect(generationStreamSnapshotSchema.parse({ ...common, operationKind: "append", replacementTurnId: null }))
      .toMatchObject({ operationKind: "append", replacementTurnId: null });
    expect(generationStreamSnapshotSchema.parse({ ...common, operationKind: "replace_latest", replacementTurnId: "33333333-3333-4333-8333-333333333333" }))
      .toMatchObject({ operationKind: "replace_latest", replacementTurnId: "33333333-3333-4333-8333-333333333333" });
    expect(generationStreamSnapshotSchema.safeParse({ ...common, operationKind: "append", replacementTurnId: "33333333-3333-4333-8333-333333333333" }).success).toBe(false);
    expect(generationStreamSnapshotSchema.safeParse({ ...common, operationKind: "replace_latest", replacementTurnId: null }).success).toBe(false);
  });

  it("rejects raw backend failure details from public generation snapshots", () => {
    const rawFailure = "MODEL_SECRET=distinctive-raw-provider-detail";
    const common = {
      id: "11111111-1111-4111-8111-111111111111",
      campaignId: "22222222-2222-4222-8222-222222222222",
      expectedTurnNumber: 2,
      status: "failed" as const,
      action: "Open the gate",
      operationKind: "append" as const,
      replacementTurnId: null,
      attempts: 1,
      partialNarration: null,
      errorCode: "provider_transport_error",
      errorMessage: rawFailure,
      resultTurnId: null,
      requestedInputMode: "action" as const,
      resolvedInputMode: "action" as const,
      inputModeSource: "explicit" as const,
      createdAt: "2026-08-03T00:00:00.000Z",
      updatedAt: "2026-08-03T00:00:00.000Z"
    };

    expect(generationJobSnapshotSchema.safeParse(common).success).toBe(false);
    expect(generationStreamSnapshotSchema.safeParse(common).success).toBe(false);
  });

  it("accepts and strips a legacy illustration-segment idempotency key", () => {
    expect(illustrationSegmentRequestSchema.parse({
      idempotencyKey: "legacy-segment-request-key"
    })).toEqual({ mode: "missing" });
  });

  describe("providerProfileInputSchema", () => {
    it("defaults Manifest to Legacy JSON and requires an explicit named model for strict schemas", () => {
      const profile = { name: "Gateway", providerType: "manifest", baseUrl: "https://gateway.test/v1", defaultModel: "auto" };
      const configuration = { textResponseFormatPolicy: "required" };
      expect(providerProfileInputSchema.parse(profile).configuration.textResponseFormatPolicy).toBe("legacy");
      expect(providerProfileInputSchema.safeParse({ ...profile, configuration }).success).toBe(false);
      expect(providerProfileInputSchema.safeParse({ ...profile, defaultModel: "upstream/writer", configuration }).success).toBe(true);
      expect(providerProfileInputSchema.safeParse({ ...profile, defaultModel: "upstream/writer",
        configuration: { textResponseFormatPolicy: "auto" } }).success).toBe(false);
    });

    it("accepts valid input with minimum required fields and applies defaults", () => {
      const input = {
        name: "My Provider",
        providerType: "openai_compatible",
        baseUrl: "https://api.openai.com/v1"
      };

      const parsed = providerProfileInputSchema.parse(input);

      expect(parsed.name).toBe("My Provider");
      expect(parsed.providerType).toBe("openai_compatible");
      expect(parsed.providerRole).toBe("text"); // Default
      expect(parsed.enabled).toBe(true); // Default
      expect(parsed.contextWindowTokens).toBe(40_960);
      expect(parsed.maxOutputTokens).toBe(25_000);
    });

    it.each(["openai", "openai_compatible", "lmstudio", "openrouter", "anthropic", "manifest"])(
      "defaults new %s Story profiles to 25,000 output tokens subject to context and explicit overrides", providerType => {
        const profile = { name: "Story", providerType, baseUrl: "https://provider.example/v1", defaultModel: "vendor/model" };
        expect(providerProfileInputSchema.parse(profile).maxOutputTokens).toBe(25_000);
        expect(providerProfileInputSchema.parse(profile).contextWindowTokens).toBe(40_960);
        expect(providerProfileInputSchema.parse({ ...profile, contextWindowTokens: 32_768 }).maxOutputTokens).toBe(20_480);
        expect(providerProfileInputSchema.parse({ ...profile, contextWindowTokens: 16_384 }).maxOutputTokens).toBe(4096);
        expect(providerProfileInputSchema.parse({ ...profile, contextWindowTokens: 8192 }).maxOutputTokens).toBe(128);
        // Leave room for the minimum prompt and the estimated input safety allowance.
        expect(providerProfileInputSchema.parse({ ...profile, contextWindowTokens: 2048 }).maxOutputTokens).toBeLessThanOrEqual(409);
        expect(providerProfileInputSchema.parse({ ...profile, contextWindowTokens: 1024 }).maxOutputTokens).toBe(128);
        expect(providerProfileInputSchema.parse({ ...profile, maxOutputTokens: 1200 }).maxOutputTokens).toBe(1200);
      }
    );

    it.each([["openai", "https://api.openai.com/v1"], ["openai_compatible", "https://provider.example/v1"], ["lmstudio", "http://localhost:1234/v1"],
      ["openrouter", "https://provider.example/v1"], ["anthropic", "https://api.anthropic.com"], ["manifest", "https://provider.example/v1"]])(
      "gives an Auxiliary profile of %s the rules and defaults of a Story profile", (providerType, baseUrl) => {
        const profile = { name: "Profile", providerType, baseUrl, defaultModel: "vendor/model" };
        for (const extra of [{}, { contextWindowTokens: 16_384 }, { configuration: { textResponseFormatPolicy: "auto" } }, { configuration: { textResponseFormatPolicy: "required" } },
          { contextWindowTokens: 4000, maxOutputTokens: 3500 }, { defaultModel: "auto", configuration: { textResponseFormatPolicy: "required" } }]) {
          const story = providerProfileInputSchema.safeParse({ ...profile, ...extra, providerRole: "text" });
          const auxiliary = providerProfileInputSchema.safeParse({ ...profile, ...extra, providerRole: "auxiliary" });
          expect(auxiliary.success, JSON.stringify(extra)).toBe(story.success);
          if (story.success) expect(auxiliary.data).toEqual({ ...story.data, providerRole: "auxiliary" });
          else expect(auxiliary.error?.issues).toEqual(story.error.issues);
        }
        expect(providerProfileInputSchema.parse({ ...profile, providerRole: "auxiliary" })).toMatchObject({ contextWindowTokens: 40_960, maxOutputTokens: 25_000 });
      }
    );

    it.each(["image", "embedding"])("keeps independent %s defaults", providerRole => {
      expect(providerProfileInputSchema.parse({
        name: "Auxiliary", providerType: "openai_compatible", providerRole, baseUrl: "https://provider.example/v1"
      })).toMatchObject({ contextWindowTokens: 32_768, maxOutputTokens: 4096 });
    });

    it("rejects text providers where maxOutputTokens is too close to contextWindowTokens", () => {
      const input = {
        name: "My Provider",
        providerType: "lmstudio",
        baseUrl: "http://localhost:1234/v1",
        providerRole: "text",
        contextWindowTokens: 4000,
        maxOutputTokens: 3500 // 3500 + 512 = 4012 >= 4000 -> Should fail
      };

      const result = providerProfileInputSchema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success && result.error) {
        expect(result.error.issues[0]?.message).toContain("Text output reserve must leave at least 512 tokens");
      }
    });

    it("accepts text providers with sufficient context window", () => {
      const input = {
        name: "My Provider",
        providerType: "lmstudio",
        baseUrl: "http://localhost:1234/v1",
        providerRole: "text",
        contextWindowTokens: 4000,
        maxOutputTokens: 2000
      };

      const result = providerProfileInputSchema.safeParse(input);
      expect(result.success).toBe(true);
    });

    it("refuses the automatic schema policy on Anthropic and OpenAI profiles, which take a verified schema only", () => {
      for (const [providerType, baseUrl] of [["anthropic", "https://api.anthropic.com"], ["openai", "https://api.openai.com/v1"]]) {
        const input = { name: "Text", providerType, baseUrl, configuration: { textResponseFormatPolicy: "auto" } };
        expect(providerProfileInputSchema.safeParse(input).success, providerType).toBe(false);
        expect(providerProfileInputSchema.safeParse({ ...input, configuration: { textResponseFormatPolicy: "required" } }).success, providerType).toBe(true);
      }
    });

    it("accepts the 30-second Sogni request-timeout default", () => {
      const result = providerProfileInputSchema.safeParse({
        name: "Sogni AI",
        providerType: "sogni",
        providerRole: "image",
        baseUrl: "https://api.sogni.ai",
        requestTimeoutMs: 30_000
      });

      expect(result.success).toBe(true);
    });

    it.each([
      "https://user:private@example.test/v1", "https://example.test/v1?tenant=private",
      "https://example.test/v1#private", "https://example.test/v1?", "http://example.test/#",
      "https://@gateway.test", "https:///gateway.test", "https://gateway.test:99999", "http://host\\@other.test"
    ])("rejects URL credentials, queries and fragments on create, test and edit (%#)", (baseUrl) => {
      for (const result of [
        providerProfileInputSchema.safeParse({ name: "Direct", providerType: "openai", baseUrl }),
        providerProfileUpdateSchema.safeParse({ baseUrl })
      ]) {
        expect(result.success).toBe(false);
        expect(result.error?.message).not.toContain("private");
      }
    });

    it("rejects invalid URLs", () => {
      const input = {
        name: "My Provider",
        providerType: "openai_compatible",
        baseUrl: "ftp://invalid-url.com" // Must be http or https
      };

      const result = providerProfileInputSchema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success && result.error) {
        expect(result.error.issues[0]?.message).toContain("Base URL must use HTTP or HTTPS");
      }
    });
  });

  describe("providerProfileUpdateSchema", () => {
    it("requires at least one field to update", () => {
      const result = providerProfileUpdateSchema.safeParse({});
      expect(result.success).toBe(false);
      if (!result.success && result.error) {
        expect(result.error.issues[0]?.message).toContain("At least one provider field is required");
      }
    });

    it("accepts a single field update", () => {
      const result = providerProfileUpdateSchema.safeParse({ name: "New Name" });
      expect(result.success).toBe(true);
    });

    it("accepts configuration updates containing streaming preferences", () => {
      const result = providerProfileUpdateSchema.safeParse({ configuration: { streaming: true } });
      expect(result.success).toBe(true);
      expect(result.success && result.data.configuration).toEqual({ streaming: true });
    });
  });

  describe("illustrationConfigSchema", () => {
    it("applies defaults when empty", () => {
      const parsed = illustrationConfigSchema.parse({});
      expect(parsed.enabled).toBe(false);
      expect(parsed.sourcePolicy).toBeUndefined();
      expect(parsed.matchingScope).toBe("world");
      expect(parsed.size).toBe("1024x1024");
      expect(parsed.outputFormat).toBe("png");
      expect(parsed.segmentWordCount).toBe(500);
      expect(parsed.imagesPerSegment).toBe(1);
      expect(parsed.segmentPromptMode).toBe("ai_refined");
      expect(parsed.refinementPrompt).toBe(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT);
    });

    it("accepts a bounded campaign-specific refinement prompt", () => {
      expect(illustrationConfigSchema.parse({ refinementPrompt: "Favor painterly fantasy lighting." }).refinementPrompt)
        .toBe("Favor painterly fantasy lighting.");
      expect(illustrationConfigSchema.safeParse({ refinementPrompt: "" }).success).toBe(false);
      expect(illustrationConfigSchema.safeParse({ refinementPrompt: "x".repeat(4_001) }).success).toBe(false);
    });

    it("requires providerProfileId when enabled", () => {
      const input = {
        enabled: true,
        model: "dall-e-3"
      };

      const result = illustrationConfigSchema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success && result.error) {
        expect(result.error.issues.some(i => i.message.includes("Select an image provider"))).toBe(true);
      }
    });

    it("requires model when enabled", () => {
      const input = {
        enabled: true,
        providerProfileId: "123e4567-e89b-12d3-a456-426614174000"
      };

      const result = illustrationConfigSchema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success && result.error) {
        expect(result.error.issues.some(i => i.message.includes("Select an image model"))).toBe(true);
      }
    });

    it("accepts valid enabled config", () => {
      const input = {
        enabled: true,
        providerProfileId: "123e4567-e89b-12d3-a456-426614174000",
        model: "dall-e-3"
      };

      const result = illustrationConfigSchema.safeParse(input);
      expect(result.success).toBe(true);
    });

    it("allows library-only operation without image or embedding providers", () => {
      const parsed = illustrationConfigSchema.parse({ sourcePolicy: "library_only", confidenceProfile: "strict" });
      expect(parsed).toMatchObject({ sourcePolicy: "library_only", confidenceProfile: "strict", matchingScope: "world" });
      expect(parsed.providerProfileId).toBeNull();
    });

    it("requires a provider and model only for provider-dependent policies", () => {
      expect(illustrationConfigSchema.safeParse({ sourcePolicy: "library_then_generate" }).success).toBe(false);
      expect(illustrationConfigSchema.safeParse({
        sourcePolicy: "library_then_generate",
        providerProfileId: "123e4567-e89b-12d3-a456-426614174000",
        model: "image-model"
      }).success).toBe(true);
    });
  });

  describe("Sogni illustration contracts", () => {
    it("accepts bounded REST settings without exposing unsupported filter controls", () => {
      expect(sogniIllustrationProviderConfigSchema.parse({})).toMatchObject({
        pollIntervalMs: 2_000,
        maximumPollIntervalMs: 10_000,
        generationTimeoutMs: 180_000,
        defaultImageCount: 1
      });
      expect(sogniIllustrationProviderConfigSchema.parse({ sensitiveContentFilter: "disabled", workflowSafeContentFilterSupported: true })).not.toHaveProperty("sensitiveContentFilter");
      expect(sogniIllustrationProviderConfigSchema.safeParse({ pollIntervalMs: 10_000, maximumPollIntervalMs: 2_000 }).success).toBe(false);
    });

    it("defaults the SDK filter to enabled and validates advanced controls", () => {
      expect(sogniSdkIllustrationProviderConfigSchema.parse({})).toMatchObject({
        contentFilter: "enabled",
        network: "fast",
        tokenType: "auto",
        defaultSizePreset: "custom",
        defaultPreviewCount: 0
      });
      expect(sogniSdkIllustrationProviderConfigSchema.safeParse({ contentFilter: "provider-default" }).success).toBe(false);
      expect(sogniSdkIllustrationProviderConfigSchema.safeParse({ defaultSeed: 4_294_967_296 }).success).toBe(false);
    });

    it("limits Sogni generation requests to two images and paired dimensions", () => {
      const base = {
        jobId: "illustration-job-1",
        idempotencyKey: "illustration-job-1:revision-1",
        prompt: "A fictional moonlit citadel.",
        modelId: "flux2"
      };
      expect(illustrationGenerationRequestSchema.parse({ ...base, imageCount: 2, width: 1280, height: 720 })).toMatchObject({ imageCount: 2 });
      expect(illustrationGenerationRequestSchema.safeParse({ ...base, imageCount: 3 }).success).toBe(false);
      expect(illustrationGenerationRequestSchema.safeParse({ ...base, width: 1280 }).success).toBe(false);
    });
  });

  describe("worldCoverRequestSchema", () => {
    it("uses vertical cover defaults and rejects unknown request fields", () => {
      expect(worldCoverRequestSchema.parse({})).toMatchObject({
        prompt: "",
        size: "1024x1536",
        aspectRatio: "2:3",
        quality: "auto",
        outputFormat: "png",
        replace: false
      });
      expect(worldCoverRequestSchema.safeParse({ secretProviderKey: "never" }).success).toBe(false);
    });
  });

  describe("providerTextRequestSchema", () => {
    it("requires at least one message", () => {
      const result = providerTextRequestSchema.safeParse({ messages: [] });
      expect(result.success).toBe(false);
    });

    it("accepts valid text request", () => {
      const result = providerTextRequestSchema.safeParse({
        messages: [{ role: "user", content: "Hello" }]
      });
      expect(result.success).toBe(true);
    });
  });

  describe("generationRequestSchema", () => {
    it("accepts only an existing story-length profile as a per-turn override", () => {
      expect(generationRequestSchema.parse({
        action: "Cross the observatory.",
        idempotencyKey: "override-request-1",
        storyLengthProfileOverride: "long"
      }).storyLengthProfileOverride).toBe("long");

      expect(generationRequestSchema.parse({
        action: "Cross the observatory.",
        idempotencyKey: "override-request-2"
      }).storyLengthProfileOverride).toBeUndefined();

      expect(generationRequestSchema.safeParse({
        action: "Cross the observatory.",
        idempotencyKey: "override-request-3",
        storyLengthProfileOverride: "marathon"
      }).success).toBe(false);
    });

    it("lets the server apply Story policy while accepting deprecated context fields from old clients", () => {
      const input = {
        action: "generate_story",
        idempotencyKey: "1234567890"
      };

      const parsed = generationRequestSchema.parse(input);
      expect(parsed.context).toEqual({});
      const context = { budgetTokens: 32000, compression: "auto", recentTurns: 8 };
      expect(generationRequestSchema.parse({ ...input, context }).context).toEqual(context);
    });

    it("preserves typed preset overrides and accepts only their exact legacy model alias", () => {
      const typed = generationRequestSchema.parse({
        action: "Open the observatory.", idempotencyKey: "typed-preset-override",
        model: "@preset/night-shift", textSelection: { kind: "openrouter_preset", slug: "night-shift" }
      });
      expect(typed.textSelection).toEqual({ kind: "openrouter_preset", slug: "night-shift" });
      expect(generationRequestSchema.safeParse({
        action: "Open the observatory.", idempotencyKey: "conflicting-preset-override",
        model: "other-model", textSelection: { kind: "openrouter_preset", slug: "night-shift" }
      }).success).toBe(false);
    });
  });

  describe("storyTurnOutputSchema", () => {
    const completeStory = (overrides: Record<string, unknown> = {}) => ({
      narration: "The story continues...",
      choices: ["Choice 1", "Choice 2", "Choice 3", "Choice 4"],
      custom_action_suggestion: "Do something else",
      scratchpad: "",
      tracker_updates: [],
      image_prompt: "",
      continuity_summary: "",
      canonical_facts: [],
      superseded_facts: [],
      canonical_fact_updates: [],
      open_threads: [],
      ...overrides
    });

    it("requires complete replacement continuity while allowing explicitly empty fields", () => {
      expect(storyTurnOutputSchema.safeParse(completeStory()).success).toBe(true);
      for (const field of [
        "scratchpad", "continuity_summary", "canonical_facts", "superseded_facts",
        "canonical_fact_updates", "open_threads"
      ] as const) {
        const missing = completeStory() as Record<string, unknown>;
        delete missing[field];
        expect(storyTurnOutputSchema.safeParse(missing).success).toBe(false);
      }
      expect(storyTurnOutputSchema.safeParse(completeStory({ open_threads: Array.from({ length: 150 }, (_, index) => `Thread ${index}`) })).success).toBe(true);
      expect(storyTurnOutputSchema.safeParse(completeStory({ open_threads: Array.from({ length: 500 }, (_, index) => `Thread ${index}`) })).success).toBe(true);
      expect(storyTurnOutputSchema.safeParse(completeStory({ open_threads: Array.from({ length: 501 }, (_, index) => `Thread ${index}`) })).success).toBe(false);
    });

    it("keeps historical incomplete output behind an explicit compatibility parser", () => {
      const historical = completeStory() as Record<string, unknown>;
      delete historical.scratchpad;
      delete historical.continuity_summary;
      delete historical.canonical_fact_updates;
      expect(storyTurnOutputSchema.safeParse(historical).success).toBe(false);
      expect(storyTurnOutputHistoricalSchema.safeParse(historical).success).toBe(true);
    });

    it("allows only safe actionable generation diagnostics", () => {
      expect(safeGenerationDiagnosticSchema.safeParse({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        field: "open_threads",
        requiredTokens: 1,
        availableTokens: 0
      }).success).toBe(true);
      expect(safeGenerationDiagnosticSchema.safeParse({ code: "unknown", operation: "story_generation", action: "adjust_context" }).success).toBe(false);
      expect(safeGenerationDiagnosticSchema.safeParse({ code: "context_budget_exceeded", operation: "story_generation", action: "adjust_context", requiredTokens: -1 }).success).toBe(false);
      expect(safeGenerationDiagnosticSchema.safeParse({ code: "context_budget_exceeded", operation: "story_generation", action: "adjust_context", message: "private scratchpad canary" }).success).toBe(false);
      expect(safeGenerationDiagnosticSchema.safeParse({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        scope: "campaign_context",
        requiredTokens: 1,
        availableTokens: 0,
        countMode: "estimated",
        estimatorVersion: "story-token-estimate-v1"
      }).success).toBe(true);
      expect(safeGenerationDiagnosticSchema.safeParse({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        countMode: "exact",
        estimatorVersion: "private-tokenizer-canary"
      }).success).toBe(false);
      expect(projectSafeGenerationDiagnostic({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        requiredTokens: 1,
        availableTokens: 0
      })).toEqual({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        requiredTokens: 1,
        availableTokens: 0
      });
      expect(projectSafeGenerationDiagnostic({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        countMode: "estimated",
        estimatorVersion: "story-token-estimate-v1"
      })).toEqual({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        countMode: "estimated",
        estimatorVersion: "story-token-estimate-v1"
      });
      expect(projectSafeGenerationDiagnostic({
        code: "context_budget_exceeded",
        operation: "story_generation",
        action: "adjust_context",
        countMode: "estimated",
        estimatorVersion: "story-token-estimate-v1",
        prompt: "private prompt canary"
      })).toBeNull();
      expect(safeGenerationDiagnosticSchema.safeParse({
        code: "continuity_output_budget_exceeded",
        operation: "story_generation",
        action: "adjust_output_or_state",
        scope: "output_skeleton"
      }).success).toBe(true);
      expect(safeGenerationDiagnosticSchema.safeParse({
        code: "extension_narration_limit_exceeded",
        operation: "event_extension",
        action: "shorten_or_replace_turn",
        scope: "extension_narration"
      }).success).toBe(true);
    });

    it("identifies a resolved prompt snapshot with protocol, schema, policy, and template hashes", () => {
      expect(storyPromptProtocolIdentity({ story_system: "abc", event_trigger: "def" }))
        .toBe("story-v16-fact-wire-distinction|story-output-v2|current-continuity-v2|event_trigger:def|story_system:abc");
    });

    it("requires exactly 4 choices", () => {
      const input = {
        narration: "The story continues...",
        choices: ["Choice 1", "Choice 2", "Choice 3"], // Only 3 choices
        custom_action_suggestion: "Do something else",
        continuity_summary: "Summary",
        canonical_facts: [],
        superseded_facts: [],
        canonical_fact_updates: [],
        open_threads: []
      };

      const result = storyTurnOutputSchema.safeParse(input);
      expect(result.success).toBe(false);
    });

    it("accepts valid story turn output", () => {
      const input = {
        narration: "The story continues...",
        choices: ["Choice 1", "Choice 2", "Choice 3", "Choice 4"],
        custom_action_suggestion: "Do something else",
        scratchpad: "Private continuity notes.",
        continuity_summary: "Summary",
        canonical_facts: [],
        superseded_facts: [],
        canonical_fact_updates: [],
        open_threads: []
      };

      const result = storyTurnOutputSchema.safeParse(input);
      expect(result.success).toBe(true);
    });
  });
});
