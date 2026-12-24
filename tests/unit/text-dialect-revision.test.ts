import { describe, expect, it } from "vitest";
import { readFrozenCacheMarkerModel, readFrozenDialectRevision, readFrozenPromptCacheLifetime, readFrozenTurnFollowUps } from "../../packages/application/src/memory/generation-context.js";
import {
  CURRENT_TEXT_DIALECT_REVISION, FIRST_TEXT_DIALECT_REVISION, TEXT_DIALECT_REVISIONS, isTextDialectRevision,
  type TextDialectRevision
} from "../../packages/contracts/src/text-provider-capabilities.js";
import { resolveDialectRevision, serializeLegacyProviderRequest, serializeProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import type { ProviderRequest, TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import { canonicalRequest } from "../../packages/story-engine/src/providers/text/prepared.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";

/**
 * Revision 2 changes three fields: an OpenRouter request sends `max_completion_tokens` in place of `max_tokens` and
 * asks for no stream usage, and an LM Studio native story turn sends `store: false`. The exact bytes of both
 * revisions are pinned in `text-wire-golden.test.ts`; this file shows which work writes which revision.
 */
const SECOND: TextDialectRevision = 2;
const THIRD: TextDialectRevision = 3;
const FOURTH: TextDialectRevision = 4;

const profile: TextProviderProfile = {
  providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/model-a",
  contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key", configuration: {}
};
const request = { systemPrompt: "You are the narrator.", input: "{\"current_turn_input\":\"Open the door.\"}" };
const onChunk = () => undefined;
const body = (prepared: { body: string }) => JSON.parse(prepared.body) as Record<string, unknown>;

describe("frozen dialect revision", () => {
  it("names the sixth revision as current, and the first as the one a job without the marker has", () => {
    expect(TEXT_DIALECT_REVISIONS).toEqual([1, 2, 3, 4, 5, 6]);
    expect(FIRST_TEXT_DIALECT_REVISION).toBe(1);
    expect(CURRENT_TEXT_DIALECT_REVISION).toBe(6);
    expect(CURRENT_TEXT_DIALECT_REVISION).toBe(TEXT_DIALECT_REVISIONS.at(-1));
    for (const value of [1, 2, 3, 4, 5, 6]) expect(isTextDialectRevision(value)).toBe(true);
    for (const value of [0, 7, "1", "4", null, undefined, 1.5]) expect(isTextDialectRevision(value)).toBe(false);
  });

  it("reads a job from an earlier build as the first revision", () => {
    for (const options of [undefined, null, "text", {}, { contextLayout: "stable-prefix-v1" }]) {
      expect(readFrozenDialectRevision(options)).toBe(FIRST_TEXT_DIALECT_REVISION);
    }
    expect(readFrozenDialectRevision({ dialectRevision: 1 })).toBe(1);
    expect(readFrozenDialectRevision({ dialectRevision: 2 })).toBe(2);
  });

  it("reads a frozen five-minute cache lifetime, and one hour when the job froze none", () => {
    for (const options of [undefined, null, "text", {}, { dialectRevision: 3 }]) expect(readFrozenPromptCacheLifetime(options)).toBeNull();
    expect(readFrozenPromptCacheLifetime({ promptCacheLifetime: "5m" })).toBe("5m");
    for (const promptCacheLifetime of ["1h", "30m", 300, null, undefined]) {
      expect(() => readFrozenPromptCacheLifetime({ promptCacheLifetime })).toThrow(/not known to this build/);
    }
  });

  it("refuses a revision this build does not know", () => {
    for (const dialectRevision of [7, 0, "1", null, undefined, { version: 1 }]) {
      expect(() => readFrozenDialectRevision({ dialectRevision })).toThrow(/not known to this build/);
    }
  });
});

describe("the dialect revision a request is written in", () => {
  it("is the first when neither the profile nor the request states one", () => {
    expect(resolveDialectRevision({}, {})).toBe(FIRST_TEXT_DIALECT_REVISION);
  });

  it("comes from the profile during planning and from the request at dispatch", () => {
    expect(resolveDialectRevision({ dialectRevision: SECOND }, {})).toBe(SECOND);
    expect(resolveDialectRevision({}, { dialectRevision: SECOND })).toBe(SECOND);
    expect(resolveDialectRevision({ dialectRevision: SECOND }, { dialectRevision: SECOND })).toBe(SECOND);
  });

  it("refuses a request and a profile that disagree", () => {
    expect(() => resolveDialectRevision({ dialectRevision: 1 }, { dialectRevision: SECOND })).toThrow(/different dialect revisions/);
  });
});

describe("a job keeps the bytes of the revision it froze", () => {
  const first = serializeProviderRequest(profile, { ...request, onChunk });

  it("writes the same bytes with no revision and with the first revision", () => {
    expect(body(first)).toMatchObject({ max_tokens: 4_096, stream: true, stream_options: { include_usage: true } });
    expect(serializeProviderRequest({ ...profile, dialectRevision: 1 }, { ...request, onChunk })).toEqual(first);
    expect(serializeProviderRequest(profile, { ...request, onChunk, dialectRevision: 1 })).toEqual(first);
  });

  it("writes the later bytes only for work that froze the later revision", () => {
    const fromProfile = serializeProviderRequest({ ...profile, dialectRevision: SECOND }, { ...request, onChunk });
    const fromRequest = serializeProviderRequest(profile, { ...request, onChunk, dialectRevision: SECOND });
    const { max_tokens: _maxTokens, stream_options: _streamOptions, ...unchanged } = body(first);
    expect(body(fromProfile)).toEqual({ ...unchanged, max_completion_tokens: 4_096 });
    expect(JSON.stringify(body(fromProfile))).toBe(fromProfile.body);
    expect(fromRequest).toEqual(fromProfile);
    expect(fromProfile.payloadHash).not.toBe(first.payloadHash);
    // The earlier job is unaffected by the later revision existing.
    expect(serializeProviderRequest(profile, { ...request, onChunk })).toEqual(first);
  });

  it("carries the revision through the legacy serializer", () => {
    const legacy = serializeLegacyProviderRequest(profile, { ...request, onChunk } as ProviderRequest);
    const { max_tokens: _maxTokens, stream_options: _streamOptions, ...unchanged } = body(legacy);
    expect(body(legacy)).toMatchObject({ max_tokens: 4_096, stream_options: { include_usage: true } });
    expect(body(serializeLegacyProviderRequest({ ...profile, dialectRevision: SECOND }, { ...request, onChunk } as ProviderRequest)))
      .toEqual({ ...unchanged, max_completion_tokens: 4_096 });
  });

  it("keeps the revision when a dispatched request is made canonical", () => {
    expect(canonicalRequest({ ...request, dialectRevision: SECOND } as ProviderRequest).dialectRevision).toBe(SECOND);
    expect(canonicalRequest(request as ProviderRequest)).not.toHaveProperty("dialectRevision");
  });
});

describe("what revision 2 changes", () => {
  const at = (target: TextProviderProfile, revision: TextDialectRevision, extra: Record<string, unknown> = {}) =>
    serializeProviderRequest({ ...target, dialectRevision: revision }, { ...request, ...extra } as never);
  const legacyAt = (target: TextProviderProfile, revision: TextDialectRevision, extra: Record<string, unknown> = {}) =>
    serializeLegacyProviderRequest({ ...target, dialectRevision: revision }, { ...request, ...extra } as ProviderRequest);
  const lmStudio: TextProviderProfile = { ...profile, providerType: "lmstudio", baseUrl: "http://lmstudio.test:1234/v1" };
  const schema = getProviderOutputSchema("story");
  const schemaContract = (streaming: boolean) => ({
    version: 1, mode: "json_schema", operation: "story", streaming, schemaVersion: schema.version, schemaHash: schema.schemaHash,
    schemaName: schema.name, schema: schema.schema, providerRoutingSlugs: [], routeConfigHash: "b".repeat(64),
    adapterProtocol: "text-schema-adapter-v1", forbidFormatFallback: true
  });

  it("asks LM Studio not to store a native story turn", () => {
    for (const extra of [{}, { onChunk }, { recoveryInput: "Return valid JSON." }]) {
      expect(body(at(lmStudio, 1, extra)).store).toBe(true);
      expect(body(at(lmStudio, SECOND, extra))).toEqual({ ...body(at(lmStudio, 1, extra)), store: false });
    }
  });

  it("keeps world authoring on LM Studio stateful, with the same bytes", () => {
    for (const extra of [{}, { onChunk }, { previousResponseId: "resp_1" }, { previousResponseId: "resp_1", recoveryInput: "Return valid JSON." }]) {
      expect(body(legacyAt(lmStudio, SECOND, extra)).store).toBe(true);
      expect(legacyAt(lmStudio, SECOND, extra)).toEqual(legacyAt(lmStudio, 1, extra));
    }
  });

  it("leaves an LM Studio schema-bound request on Chat Completions as it was", () => {
    for (const streaming of [false, true]) {
      const extra = { responseContract: schemaContract(streaming), ...(streaming ? { onChunk } : {}) };
      expect(at(lmStudio, SECOND, extra)).toEqual(at(lmStudio, 1, extra));
    }
  });

  it("leaves OpenAI-compatible, Manifest, Anthropic and OpenAI requests as they were", () => {
    for (const providerType of ["openai_compatible", "manifest", "anthropic", "openai"] as const) {
      const target = { ...profile, providerType };
      for (const extra of [{}, { onChunk }, { recoveryInput: "Return valid JSON." }]) {
        expect(at(target, SECOND, extra), providerType).toEqual(at(target, 1, extra));
        expect(legacyAt(target, SECOND, extra), providerType).toEqual(legacyAt(target, 1, extra));
      }
    }
  });
});

describe("what revision 3 changes", () => {
  const anthropic: TextProviderProfile = { ...profile, providerType: "anthropic", baseUrl: "https://api.anthropic.com" };
  const at = (target: TextProviderProfile, revision: TextDialectRevision, extra: Record<string, unknown> = {}) =>
    serializeProviderRequest({ ...target, dialectRevision: revision }, { ...request, ...extra } as never);
  const legacyAt = (target: TextProviderProfile, revision: TextDialectRevision, extra: Record<string, unknown> = {}) =>
    serializeLegacyProviderRequest({ ...target, dialectRevision: revision }, { ...request, ...extra } as ProviderRequest);
  // A story input in the stable-prefix layout: the world's rules and canon come first, then the facts and the ledger.
  const storyInput = JSON.stringify({
    authoritative_context: {
      authoritativeRules: ["Magic has a cost."], worldCanon: { name: "Vale" },
      protectedFacts: [{ id: "f1", content: "The gate is shut." }], storyLedger: { entries: [] }, currentScene: { turn: 4 }
    },
    current_turn_input: { mode: "action", text: "Open the door." }
  });
  const prefix = "{\"authoritative_context\":{\"authoritativeRules\":[\"Magic has a cost.\"],\"worldCanon\":{\"name\":\"Vale\"}";

  it("marks the end of the world's rules and canon in a story input, with a one-hour lifetime by default", () => {
    const sent = body(at(anthropic, THIRD, { input: storyInput }));
    expect(sent.system).toBe(request.systemPrompt);
    expect((sent.messages as unknown[])[0]).toEqual({ role: "user", content: [
      { type: "text", text: prefix, cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: storyInput.slice(prefix.length) }
    ] });
    // The two blocks carry the input unchanged.
    const blocks = (sent.messages as Array<{ content: Array<{ text: string }> }>)[0]!.content;
    expect(blocks.map((block) => block.text).join("")).toBe(storyInput);
  });

  it("writes the five-minute lifetime as the provider default, without ttl", () => {
    const sent = body(at({ ...anthropic, configuration: { promptCacheLifetime: "5m" } }, THIRD, { input: storyInput }));
    expect((sent.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content[0]!.cache_control).toEqual({ type: "ephemeral" });
  });

  it("marks the end of the system prompt when the input has no world rules or canon to start it", () => {
    for (const extra of [{}, { onChunk }, { recoveryInput: "Return valid JSON." }]) {
      const sent = body(at(anthropic, THIRD, extra));
      expect(sent.system).toEqual([{ type: "text", text: request.systemPrompt, cache_control: { type: "ephemeral", ttl: "1h" } }]);
      expect(sent).toEqual({ ...body(at(anthropic, SECOND, extra)), system: sent.system });
    }
    expect(body(at(anthropic, THIRD, { systemPrompt: "" }))).toEqual(body(at(anthropic, SECOND, { systemPrompt: "" })));
  });

  it("keeps exactly one breakpoint on a recovery, in the first user message", () => {
    const sent = at(anthropic, THIRD, { input: storyInput, recoveryInput: "Return valid JSON." }).body;
    expect(sent.split("cache_control").length - 1).toBe(1);
  });

  it("carries the breakpoint through the legacy serializer only at the revision that asks for it", () => {
    expect(legacyAt(anthropic, SECOND, { input: storyInput })).toEqual(legacyAt(anthropic, 1, { input: storyInput }));
    expect(body(legacyAt(anthropic, THIRD, { input: storyInput })).messages).toEqual(body(at(anthropic, THIRD, { input: storyInput })).messages);
  });

  it("leaves every other provider type as it was at revision 2", () => {
    for (const providerType of ["lmstudio", "openrouter", "openai_compatible", "manifest"] as const) {
      const target = { ...profile, providerType };
      for (const extra of [{}, { onChunk }, { input: storyInput }]) {
        expect(at(target, THIRD, extra), providerType).toEqual(at(target, SECOND, extra));
        expect(legacyAt(target, THIRD, extra), providerType).toEqual(legacyAt(target, SECOND, extra));
      }
    }
  });
});

describe("what revision 4 changes", () => {
  const at = (target: TextProviderProfile, revision: TextDialectRevision, extra: Record<string, unknown> = {}) =>
    serializeProviderRequest({ ...target, dialectRevision: revision }, { ...request, ...extra } as never);
  const legacyAt = (target: TextProviderProfile, revision: TextDialectRevision, extra: Record<string, unknown> = {}) =>
    serializeLegacyProviderRequest({ ...target, dialectRevision: revision }, { ...request, ...extra } as ProviderRequest);
  const storyInput = JSON.stringify({
    authoritative_context: { authoritativeRules: ["Magic has a cost."], worldCanon: { name: "Vale" }, storyLedger: { entries: [] } },
    current_turn_input: { mode: "action", text: "Open the door." }
  });
  const prefix = "{\"authoritative_context\":{\"authoritativeRules\":[\"Magic has a cost.\"],\"worldCanon\":{\"name\":\"Vale\"}";
  const marked = { ...profile, cacheMarkerModel: profile.model };

  it("reads the frozen cache marker model, and refuses a malformed one", () => {
    expect(readFrozenCacheMarkerModel(undefined)).toBeNull();
    expect(readFrozenCacheMarkerModel({ dialectRevision: 4 })).toBeNull();
    expect(readFrozenCacheMarkerModel({ cacheMarkerModel: "vendor/model-a" })).toBe("vendor/model-a");
    for (const cacheMarkerModel of ["", " ", 4, null, "x".repeat(501)]) {
      expect(() => readFrozenCacheMarkerModel({ cacheMarkerModel })).toThrow(/malformed/);
    }
  });

  it("reads the frozen split of a turn, and refuses a version that it does not know", () => {
    expect(readFrozenTurnFollowUps(undefined)).toBeNull(); expect(readFrozenTurnFollowUps({ dialectRevision: 4 })).toBeNull();
    expect(readFrozenTurnFollowUps({ turnFollowUps: "turn-follow-ups-v1" })).toBe("turn-follow-ups-v1");
    for (const turnFollowUps of ["turn-follow-ups-v2", true, null, undefined]) expect(() => readFrozenTurnFollowUps({ turnFollowUps })).toThrow();
  });

  it("marks the end of the world's rules and canon for a model the job froze, with no lifetime", () => {
    const sent = body(at(marked, FOURTH, { input: storyInput }));
    expect((sent.messages as unknown[])[1]).toEqual({ role: "user", content: [
      { type: "text", text: prefix, cache_control: { type: "ephemeral" } },
      { type: "text", text: storyInput.slice(prefix.length) }
    ] });
    expect(sent).toEqual({ ...body(at(profile, FOURTH, { input: storyInput })), messages: sent.messages });
    // The same marker comes from the request at dispatch.
    expect(at(profile, FOURTH, { input: storyInput, cacheMarkerModel: profile.model })).toEqual(at(marked, FOURTH, { input: storyInput }));
  });

  it("marks the end of the system prompt when the input has no world rules or canon to start it", () => {
    for (const extra of [{}, { onChunk }, { recoveryInput: "Return valid JSON." }]) {
      const sent = body(at(marked, FOURTH, extra));
      expect((sent.messages as unknown[])[0]).toEqual({ role: "system", content: [
        { type: "text", text: request.systemPrompt, cache_control: { type: "ephemeral" } }] });
      expect(sent.messages as unknown[]).toHaveLength((body(at(profile, FOURTH, extra)).messages as unknown[]).length);
    }
  });

  it("sends no marker for a model that caches automatically, or for another model than the one the job froze", () => {
    for (const extra of [{}, { onChunk }, { input: storyInput }]) {
      expect(at(profile, FOURTH, extra)).toEqual(at(profile, THIRD, extra));
      expect(at({ ...profile, cacheMarkerModel: "vendor/model-b" }, FOURTH, extra)).toEqual(at(profile, THIRD, extra));
      expect(at(profile, FOURTH, { ...extra, cacheMarkerModel: "vendor/model-b" })).toEqual(at(profile, THIRD, extra));
    }
  });

  it("keeps the earlier revisions' bytes for a model the job froze", () => {
    for (const revision of [1, 2, 3] as const) {
      expect(at(marked, revision, { input: storyInput })).toEqual(at(profile, revision, { input: storyInput }));
      expect(legacyAt(marked, revision, { input: storyInput })).toEqual(legacyAt(profile, revision, { input: storyInput }));
    }
    expect(body(legacyAt(marked, FOURTH, { input: storyInput })).messages).toEqual(body(at(marked, FOURTH, { input: storyInput })).messages);
  });

  it("leaves every other provider type as it was at revision 3", () => {
    for (const providerType of ["lmstudio", "openai_compatible", "manifest", "anthropic"] as const) {
      const target = { ...marked, providerType };
      for (const extra of [{}, { onChunk }, { input: storyInput }]) {
        expect(at(target, FOURTH, extra), providerType).toEqual(at(target, THIRD, extra));
        expect(legacyAt(target, FOURTH, extra), providerType).toEqual(legacyAt(target, THIRD, extra));
      }
    }
  });

  it("keeps the cache marker model when a dispatched request is made canonical", () => {
    expect(canonicalRequest({ ...request, cacheMarkerModel: "vendor/model-a" } as ProviderRequest).cacheMarkerModel).toBe("vendor/model-a");
    expect(canonicalRequest(request as ProviderRequest)).not.toHaveProperty("cacheMarkerModel");
  });
});

describe("compatible Chat revision 5", () => {
  const compatible = { ...profile, providerType: "openai_compatible" as const };
  const modern = { ...compatible, configuration: { chatCompletions: { preset: "modern" } } };

  it("pins unversioned compatible plans with settings to their original wire revision", () => {
    expect(resolveDialectRevision({ providerType: "openai_compatible", configuration: modern.configuration }, {})).toBe(5);
  });

  it("honors manual overrides on direct calls while keeping the original bytes for older revisions", () => {
    const custom = { ...compatible, configuration: { chatCompletions: { preset: "legacy", tokenLimitField: "max_completion_tokens",
      instructionRole: "developer", sampling: false, streamUsageOption: false, jsonObject: false } } };
    for (const serialize of [serializeProviderRequest, serializeLegacyProviderRequest]) {
      const stream = { ...request, onChunk };
      expect(body(serialize(custom, stream))).toEqual({
        model: profile.model, messages: [{ role: "developer", content: request.systemPrompt }, { role: "user", content: request.input }],
        max_completion_tokens: 4096, stream: true
      });
      for (const dialectRevision of [1, 2, 3, 4] as const) {
        expect(serialize(custom, { ...stream, dialectRevision })).toEqual(serialize(compatible, { ...stream, dialectRevision }));
      }
      expect(serialize({ ...compatible, configuration: { chatCompletions: { preset: "legacy" } } }, stream)).toEqual(serialize(compatible, stream));
    }
  });

  it("uses the same Modern fields for streamed canonical and legacy JSON, preserving old job bytes", () => {
    for (const serialize of [serializeProviderRequest, serializeLegacyProviderRequest]) {
      const stream = { ...request, onChunk, dialectRevision: CURRENT_TEXT_DIALECT_REVISION };
      expect(body(serialize(modern, stream))).toEqual({
        model: profile.model, messages: [{ role: "developer", content: request.systemPrompt }, { role: "user", content: request.input }],
        max_completion_tokens: 4096, response_format: { type: "json_object" }, stream: true
      });
      const legacy = serialize(compatible, { ...stream, dialectRevision: FOURTH });
      expect(serialize(compatible, stream)).toEqual(legacy);
      expect(serialize(modern, { ...stream, dialectRevision: FOURTH })).toEqual(legacy);
    }
  });
});

describe("native Responses revision 6", () => {
  const target = { ...profile, providerType: "openai" as const, model: "gpt-4o", baseUrl: "https://api.openai.com/v1" };
  for (const serialize of [serializeProviderRequest, serializeLegacyProviderRequest]) {
    it(`keeps the trusted instructions and stable user context at separate boundaries with ${serialize.name}`, () => {
      const turn = (canon: string, action: string) => {
        const input = JSON.stringify({ authoritative_context: { authoritativeRules: ["Listen"], worldCanon: canon, currentScene: action }, current_turn_input: action });
        const payload = JSON.parse(serialize({ ...target, dialectRevision: 6 }, { ...request, input }).body);
        expect(payload).not.toHaveProperty("instructions");
        expect(payload.input.slice(1).map((m: { content: string }) => m.content).join("")).toBe(input);
        return payload.input;
      };
      const first = turn("North", "Open"), next = turn("North", "Wait");
      expect(first.slice(0, 2)).toEqual([{ role: "developer", content: request.systemPrompt },
        { role: "user", content: '{"authoritative_context":{"authoritativeRules":["Listen"],"worldCanon":"North"' }]);
      expect(next.slice(0, 2)).toEqual(first.slice(0, 2));
      expect(next[2]).not.toEqual(first[2]);
      expect(turn("South", "Wait")[1]).not.toEqual(next[1]);
    });

    it(`marks the stable user prefix only for a supported native model with ${serialize.name}`, () => {
      const prefix = '{"authoritative_context":{"worldCanon":"North"';
      const story = { ...request, input: prefix + '},"current_turn_input":"Go."}' };
      const payload = JSON.parse(serialize({ ...target, dialectRevision: 6, model: "gpt-6.2-astra" }, story).body);
      expect(payload.prompt_cache_options).toEqual({ mode: "explicit" });
      expect(payload.input[1]).toEqual({ role: "user", content: [
        { type: "input_text", text: prefix, prompt_cache_breakpoint: { mode: "explicit" } }
      ] });
      expect(prefix + payload.input[2].content).toBe(story.input);
      for (const [model, value] of [["gpt-4o", story], ["other-gpt-6.2-astra", story], ["gpt-6.2-astra", request]] as const) {
        const unmarked = serialize({ ...target, dialectRevision: 6, model }, value).body;
        expect(unmarked).not.toContain("prompt_cache_breakpoint");
        expect(unmarked).not.toContain("prompt_cache_options");
      }
    });

    it(`sends effort only on a matching revision and native model with ${serialize.name}`, () => {
      const reasoning = { ...target, model: "o3", configuration: { reasoningEffort: "medium" } };
      const payload = body(serialize({ ...reasoning, dialectRevision: 6 }, request));
      expect(payload.reasoning).toEqual({ effort: "medium" });
      expect(payload).not.toHaveProperty("temperature");
      expect(body(serialize({ ...reasoning, dialectRevision: 5 }, request))).not.toHaveProperty("reasoning");
      for (const model of ["other/o3", "gpt-4o"]) {
        expect(body(serialize({ ...reasoning, model, dialectRevision: 6 }, request))).not.toHaveProperty("reasoning");
      }
    });

    it(`preserves exact original bytes through revision 5 with ${serialize.name}`, () => {
      for (const dialectRevision of [1, 2, 3, 4, 5] as const) {
        expect(serialize({ ...target, dialectRevision }, { systemPrompt: "Rules", input: "Wait." }).body)
          .toBe('{"model":"gpt-4o","instructions":"Rules","input":[{"role":"user","content":"Wait."}],"max_output_tokens":4096,"temperature":0.8,"store":false}');
      }
    });
  }
});
