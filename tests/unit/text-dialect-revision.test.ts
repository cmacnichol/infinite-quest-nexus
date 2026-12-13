import { describe, expect, it } from "vitest";
import { readFrozenDialectRevision } from "../../packages/application/src/memory/generation-context.js";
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

const profile: TextProviderProfile = {
  providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/model-a",
  contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key", configuration: {}
};
const request = { systemPrompt: "You are the narrator.", input: "{\"current_turn_input\":\"Open the door.\"}" };
const onChunk = () => undefined;
const body = (prepared: { body: string }) => JSON.parse(prepared.body) as Record<string, unknown>;

describe("frozen dialect revision", () => {
  it("names the second revision as current, and the first as the one a job without the marker has", () => {
    expect(TEXT_DIALECT_REVISIONS).toEqual([1, 2]);
    expect(FIRST_TEXT_DIALECT_REVISION).toBe(1);
    expect(CURRENT_TEXT_DIALECT_REVISION).toBe(2);
    expect(CURRENT_TEXT_DIALECT_REVISION).toBe(TEXT_DIALECT_REVISIONS.at(-1));
    for (const value of [1, 2]) expect(isTextDialectRevision(value)).toBe(true);
    for (const value of [0, 3, "1", "2", null, undefined, 1.5]) expect(isTextDialectRevision(value)).toBe(false);
  });

  it("reads a job from an earlier build as the first revision", () => {
    for (const options of [undefined, null, "text", {}, { contextLayout: "stable-prefix-v1" }]) {
      expect(readFrozenDialectRevision(options)).toBe(FIRST_TEXT_DIALECT_REVISION);
    }
    expect(readFrozenDialectRevision({ dialectRevision: 1 })).toBe(1);
    expect(readFrozenDialectRevision({ dialectRevision: 2 })).toBe(2);
  });

  it("refuses a revision this build does not know", () => {
    for (const dialectRevision of [3, 0, "1", null, undefined, { version: 1 }]) {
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
