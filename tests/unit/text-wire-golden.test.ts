import { describe, expect, it } from "vitest";
import {
  sendPreparedProviderRequest,
  type ProviderRequest,
  type ProviderTransport,
  type TextProviderProfile
} from "../../packages/story-engine/src/providers.js";
import {
  serializeBoundFrozenPresetProviderRequest,
  serializeLegacyProviderRequest,
  serializeProviderRequest,
  type PreparedProviderRequest,
  type ProviderRequestSerializationOptions
} from "../../packages/story-engine/src/provider-request.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { queuedResponsePolicyV2Schema } from "../../packages/contracts/src/generation-response-contract.js";
import { STORY_PRESET_ROUTE_PROTOCOL_V2, deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { resolveGenerationResponseContractsV2 } from "../../services/runtime/src/generation-response-contract.js";
import type { TextDialectRevision } from "../../packages/contracts/src/text-provider-capabilities.js";

/**
 * Pins the exact request bytes, endpoint and headers of every text wire dialect.
 * A validated draft is bound to the hash of the request that produced it, so a
 * refactor of the provider layer must not change any value recorded here.
 *
 * A job keeps the dialect revision it was prepared with, so every revision is
 * pinned: the first block states no revision and records revision 1, the bytes
 * of every job prepared before revisions were recorded; the second block
 * records revision 2, the third revision 3 and the fourth revision 4. A new
 * revision adds a block and leaves the others as they are.
 */
const PROVIDER_TYPES = ["lmstudio", "openrouter", "openai_compatible", "manifest", "anthropic", "openai"] as const;

const BASE_URLS: Record<(typeof PROVIDER_TYPES)[number], string> = {
  lmstudio: "http://lmstudio.test:1234/v1",
  openrouter: "https://openrouter.ai/api/v1",
  openai_compatible: "http://compatible.test:8080",
  manifest: "https://manifest.test/v1",
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1"
};

function profile(providerType: (typeof PROVIDER_TYPES)[number]): TextProviderProfile {
  return {
    providerType,
    baseUrl: BASE_URLS[providerType],
    model: "vendor/model-a",
    contextWindowTokens: 131_072,
    maxOutputTokens: 4_096,
    temperature: 0.8,
    apiKey: "test-key",
    configuration: {}
  };
}

const onChunk = () => undefined;
const draft = JSON.stringify({ narration: "Rejected.", choices: [] });

function contract(mode: "json_object" | "json_schema", streaming: boolean, providerType: string) {
  if (mode === "json_object") return { version: 1, mode, operation: "story", streaming, forbidFormatFallback: true } as const;
  const schema = getProviderOutputSchema("story");
  return {
    version: 1, mode, operation: "story", streaming,
    schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
    providerRoutingSlugs: providerType === "openrouter" ? ["provider/region"] : [],
    routeConfigHash: "b".repeat(64), adapterProtocol: "text-schema-adapter-v1", forbidFormatFallback: true
  } as const;
}

type Variant = Readonly<{
  name: string;
  request: (providerType: string) => Record<string, unknown>;
  options?: ProviderRequestSerializationOptions;
}>;

const CANONICAL_VARIANTS: readonly Variant[] = [
  { name: "plain", request: () => ({}) },
  { name: "streaming", request: () => ({ onChunk }) },
  { name: "no response format", request: () => ({}), options: { responseFormat: false } },
  { name: "narrower output", request: () => ({ maxOutputTokens: 512 }) },
  { name: "recovery", request: () => ({ recoveryInput: "Return valid JSON." }) },
  { name: "recovery with complete draft", request: () => ({ recoveryInput: "Return valid JSON.", completeRejectedDraft: { content: draft, complete: true } }) },
  { name: "json_object contract", request: (type) => ({ responseContract: contract("json_object", false, type) }) },
  { name: "json_object contract streaming", request: (type) => ({ onChunk, responseContract: contract("json_object", true, type) }) },
  { name: "json_schema contract", request: (type) => ({ responseContract: contract("json_schema", false, type) }) },
  { name: "json_schema contract streaming", request: (type) => ({ onChunk, responseContract: contract("json_schema", true, type) }) }
];

const LEGACY_VARIANTS: readonly Variant[] = [
  { name: "plain", request: () => ({}) },
  { name: "streaming", request: () => ({ onChunk }) },
  { name: "no response format", request: () => ({}), options: { responseFormat: false } },
  { name: "recovery", request: () => ({ recoveryInput: "Return valid JSON.", rejectedResponse: "{broken" }) },
  { name: "recovery on a response chain", request: () => ({ recoveryInput: "Return valid JSON.", previousResponseId: "resp_1" }) },
  { name: "response chain", request: () => ({ previousResponseId: "resp_1" }) }
];

/**
 * Every recorded request belongs to a campaign, as a story turn does, so it carries the campaign's prompt cache key.
 * Only a dialect with a body field for it (OpenAI Responses) writes it; every other dialect's bytes are unchanged.
 */
const base = {
  systemPrompt: "You are the narrator.",
  input: "{\"current_turn_input\":\"Open the door.\"}",
  promptCacheKey: "0123456789abcdef".repeat(4)
};

function capturingTransport(seen: Array<{ url: string; headers: unknown; body: unknown }>): ProviderTransport {
  return {
    async fetch(_profile, _operation, url, init) {
      seen.push({ url, headers: init.headers, body: init.body });
      return new Response("{}", { status: 200 });
    },
    async validateSdkEndpoint() { /* not used */ },
    async close() { /* not used */ }
  };
}

async function record(providerType: (typeof PROVIDER_TYPES)[number], variant: Variant, legacy: boolean, revision?: TextDialectRevision) {
  const target = { ...profile(providerType), ...(revision === undefined ? {} : { dialectRevision: revision }) };
  const request = { ...base, ...variant.request(providerType) };
  return dispatched(target, () => legacy
    ? serializeLegacyProviderRequest(target, request as ProviderRequest, variant.options)
    : serializeProviderRequest(target, request as never, variant.options));
}

async function dispatched(target: TextProviderProfile, serialize: () => PreparedProviderRequest) {
  try {
    const prepared = serialize();
    const seen: Array<{ url: string; headers: unknown; body: unknown }> = [];
    await sendPreparedProviderRequest(target, prepared, capturingTransport(seen), undefined, "campaign-session");
    return {
      body: prepared.body,
      payloadHash: prepared.payloadHash,
      lmStudioChatCompletions: prepared.lmStudioChatCompletions ?? false,
      ...(prepared.responseCache === undefined ? {} : { responseCache: prepared.responseCache }),
      url: seen[0]?.url,
      headers: seen[0]?.headers,
      sentPreparedBody: seen[0]?.body === prepared.body
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const hashA = "a".repeat(64);

/** A frozen OpenRouter preset route: remote `@preset/` routing, or one named model with a provider policy. */
function boundPreset(remote: boolean, streaming: boolean, revision?: TextDialectRevision) {
  const modelId = remote ? "@preset/golden-writer" : "vendor/model-b";
  const invocationKey = streaming ? "story:stream" : "story:nonstream";
  const routeBasisDraft = {
    version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "golden-writer" },
    preset: { slug: "golden-writer", versionId: "golden-v1", configHash: hashA },
    candidates: [{ modelId, providerPolicy: { only: ["provider/region"], require_parameters: true }, contextWindowTokens: 48_000, maxOutputTokens: 2_048 }],
    presetSystemPrompt: "", parameters: { temperature: 0.11 }, endpointReference: "golden-endpoint",
    credentialReference: "golden-credential", profileRevision: "golden-profile", authorityRevision: "golden-authority",
    requestTimeoutMs: 30_000, protocolVersion: STORY_PRESET_ROUTE_PROTOCOL_V2
  };
  const routeBasis = { ...routeBasisDraft, routeBasisHash: textExecutionRouteBasisHash({ ...routeBasisDraft, routeBasisHash: hashA }) };
  const queuedPolicy = queuedResponsePolicyV2Schema.parse({
    version: 2, policy: "required", providerProfileId: "10000000-0000-4000-8000-000000000012",
    admission: { mode: "json_schema", basis: "preset_trusted" },
    authority: { kind: "preset_trusted", routeBasisHash: routeBasis.routeBasisHash, selection: routeBasis.selection,
      endpointReference: routeBasis.endpointReference, credentialReference: routeBasis.credentialReference,
      authorityRevision: routeBasis.authorityRevision, profileRevision: routeBasis.profileRevision },
    operationClosureVersion: 2, invocationKeys: [invocationKey]
  });
  const frozen = resolveGenerationResponseContractsV2({ queuedPolicy, routeProtocolVersion: STORY_PRESET_ROUTE_PROTOCOL_V2, capabilityEvidenceHash: "b".repeat(64) });
  const trustedOperationPrompt = "Golden frozen writer instructions.";
  const plan = deriveTextExecutionPlan(routeBasis, trustedOperationPrompt);
  const target = { ...profile("openrouter"), model: modelId, ...(revision === undefined ? {} : { dialectRevision: revision }) };
  return dispatched(target, () => serializeBoundFrozenPresetProviderRequest(target, {
    systemPrompt: plan.prompt, input: base.input, ...(streaming ? { onChunk } : {})
  }, { frozen, routeBasis, plan, invocationKey, operation: "story_generation", trustedOperationPrompt }));
}

/**
 * A verified version 2 contract on an Anthropic profile, bound to the Anthropic wire version of a schema, or on an
 * OpenAI profile, bound to a version OpenAI takes as it is or to its OpenAI wire version.
 */
function schemaRequest(providerType: "anthropic" | "openai", operation: "story" | "choices", version: string, streaming: boolean, recovery = false) {
  const target = profile(providerType);
  const schema = getProviderOutputSchemaV2(operation, version);
  const responseContract = {
    version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
    schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
    admission: { mode: "json_schema", basis: "model_verified", verification: {
      version: 2, providerType, endpointIdentity: "golden-endpoint", model: target.model, routeConfigHash: hashA,
      adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming,
      verifiedAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-20T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true } },
    authority: { kind: "model_verified", providerProfileId: "10000000-0000-4000-8000-000000000012", providerType,
      endpointIdentity: "golden-endpoint", model: target.model, providerConfigurationHash: "b".repeat(64), routeConfigHash: hashA,
      verificationRegistryHash: "c".repeat(64) }
  };
  return dispatched(target, () => serializeProviderRequest(target, {
    ...base, responseContract, ...(streaming ? { onChunk } : {}),
    ...(recovery ? { recoveryInput: "Return valid JSON.", completeRejectedDraft: { content: draft, complete: true } } : {})
  } as never));
}

/** An OpenAI profile for a model in a family that takes a temperature (see `modelAcceptsSampling`). */
function openAiSamplingRequest(legacy: boolean, recovery: boolean) {
  const target = { ...profile("openai"), model: "gpt-4.1-mini" };
  const request = { ...base, ...(recovery ? { recoveryInput: "Return valid JSON." } : {}) };
  return dispatched(target, () => legacy
    ? serializeLegacyProviderRequest(target, request as ProviderRequest)
    : serializeProviderRequest(target, request as never));
}

describe("text wire golden requests", () => {
  it.each([false, true])("sends the opaque Manifest campaign header only at dispatch, streaming %s", async streaming => {
    const target = profile("manifest");
    const prepared = serializeProviderRequest(target, { ...base, ...(streaming ? { onChunk } : {}) } as never);
    const seen: Array<{ url: string; headers: unknown; body: unknown }> = [];
    const transport = capturingTransport(seen);
    await sendPreparedProviderRequest(target, prepared, transport, undefined, hashA, streaming);
    await sendPreparedProviderRequest(target, prepared, transport, undefined, undefined, streaming);
    expect(seen[0]?.headers).toEqual({ ...seen[1]?.headers as object, "x-session-key": hashA });
    expect(seen[1]?.headers).not.toHaveProperty("x-session-key");
    expect(seen.map(call => call.body)).toEqual([prepared.body, prepared.body]);
  });

  for (const legacy of [false, true]) {
    for (const recovery of [false, true]) {
      it(`${legacy ? "legacy" : "canonical"} openai: model that takes a temperature${recovery ? ", recovery" : ""}`, async () => {
        expect(await openAiSamplingRequest(legacy, recovery)).toMatchSnapshot();
      });
    }
    // World authoring, cast discovery and a profile's test request have no campaign, so they send no key.
    it(`${legacy ? "legacy" : "canonical"} openai: request without a campaign`, async () => {
      const recorded = await record("openai", { name: "no campaign", request: () => ({ promptCacheKey: undefined }) }, legacy);
      expect(JSON.parse(String((recorded as { body?: string }).body))).not.toHaveProperty("prompt_cache_key");
      expect(recorded).toMatchSnapshot();
    });
  }

  it("schema-bound openai: story", async () => {
    expect(await schemaRequest("openai", "story", "story-native-v3-openai-wire", false)).toMatchSnapshot();
  });
  it("schema-bound openai: story streaming", async () => {
    expect(await schemaRequest("openai", "story", "story-native-v3-openai-wire", true)).toMatchSnapshot();
  });
  it("schema-bound openai: choices recovery", async () => {
    expect(await schemaRequest("openai", "choices", "choices-v2", false, true)).toMatchSnapshot();
  });

  it("schema-bound anthropic: story", async () => {
    expect(await schemaRequest("anthropic", "story", "story-native-v3-anthropic-wire", false)).toMatchSnapshot();
  });
  it("schema-bound anthropic: story streaming", async () => {
    expect(await schemaRequest("anthropic", "story", "story-native-v3-anthropic-wire", true)).toMatchSnapshot();
  });
  it("schema-bound anthropic: choices recovery", async () => {
    expect(await schemaRequest("anthropic", "choices", "choices-v2-anthropic-wire", false, true)).toMatchSnapshot();
  });

  for (const remote of [true, false]) {
    for (const streaming of [false, true]) {
      it(`bound preset openrouter: ${remote ? "remote preset" : "named model"}${streaming ? " streaming" : ""}`, async () => {
        expect(await boundPreset(remote, streaming)).toMatchSnapshot();
      });
    }
  }

  for (const providerType of PROVIDER_TYPES) {
    for (const variant of CANONICAL_VARIANTS) {
      it(`canonical ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, false)).toMatchSnapshot();
      });
    }
    for (const variant of LEGACY_VARIANTS) {
      it(`legacy ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, true)).toMatchSnapshot();
      });
    }
  }
});

describe("text wire golden requests at dialect revision 2", () => {
  for (const remote of [true, false]) {
    for (const streaming of [false, true]) {
      it(`bound preset openrouter: ${remote ? "remote preset" : "named model"}${streaming ? " streaming" : ""}`, async () => {
        expect(await boundPreset(remote, streaming, 2)).toMatchSnapshot();
      });
    }
  }

  for (const providerType of PROVIDER_TYPES) {
    for (const variant of CANONICAL_VARIANTS) {
      it(`canonical ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, false, 2)).toMatchSnapshot();
      });
    }
    for (const variant of LEGACY_VARIANTS) {
      it(`legacy ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, true, 2)).toMatchSnapshot();
      });
    }
  }
});

/** A story input in the stable-prefix layout, which starts with the world's rules and canon. */
const storyInput = JSON.stringify({
  authoritative_context: {
    authoritativeRules: ["Magic has a cost."], worldCanon: { name: "Vale", era: "After the flood" },
    protectedFacts: [{ id: "f1", content: "The gate is shut." }], protectedFactsOmitted: 0,
    storyLedger: { version: "story-ledger-v1", entries: [] }, selectedCharacterId: "c1", currentScene: { turn: 4 }
  },
  instructions: ["Continue the story."],
  current_turn_input: { mode: "action", text: "Open the door." }
});

describe("text wire golden requests at dialect revision 3", () => {
  for (const remote of [true, false]) {
    for (const streaming of [false, true]) {
      it(`bound preset openrouter: ${remote ? "remote preset" : "named model"}${streaming ? " streaming" : ""}`, async () => {
        expect(await boundPreset(remote, streaming, 3)).toMatchSnapshot();
      });
    }
  }

  for (const providerType of PROVIDER_TYPES) {
    for (const variant of CANONICAL_VARIANTS) {
      it(`canonical ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, false, 3)).toMatchSnapshot();
      });
    }
    for (const variant of LEGACY_VARIANTS) {
      it(`legacy ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, true, 3)).toMatchSnapshot();
      });
    }
  }

  const storyVariants: readonly Variant[] = [
    { name: "story input", request: () => ({ input: storyInput }) },
    { name: "story input streaming", request: () => ({ input: storyInput, onChunk }) },
    { name: "story input recovery", request: () => ({ input: storyInput, recoveryInput: "Return valid JSON.", completeRejectedDraft: { content: draft, complete: true } }) }
  ];
  for (const lifetime of [undefined, "5m", "1h"] as const) {
    for (const variant of storyVariants) {
      it(`canonical anthropic: ${variant.name}, cache lifetime ${lifetime ?? "unset"}`, async () => {
        const target = { ...profile("anthropic"), dialectRevision: 3 as const, configuration: lifetime ? { promptCacheLifetime: lifetime } : {} };
        expect(await dispatched(target, () => serializeProviderRequest(target, { ...base, ...variant.request("anthropic") } as never, variant.options)))
          .toMatchSnapshot();
      });
    }
  }
});

describe("text wire golden requests at dialect revision 4", () => {
  for (const remote of [true, false]) {
    for (const streaming of [false, true]) {
      it(`bound preset openrouter: ${remote ? "remote preset" : "named model"}${streaming ? " streaming" : ""}`, async () => {
        expect(await boundPreset(remote, streaming, 4)).toMatchSnapshot();
      });
    }
  }

  for (const providerType of PROVIDER_TYPES) {
    for (const variant of CANONICAL_VARIANTS) {
      it(`canonical ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, false, 4)).toMatchSnapshot();
      });
    }
    for (const variant of LEGACY_VARIANTS) {
      it(`legacy ${providerType}: ${variant.name}`, async () => {
        expect(await record(providerType, variant, true, 4)).toMatchSnapshot();
      });
    }
  }

  // OpenRouter, for a model the job froze as one whose listing has a cache-write price, and for one that caches
  // automatically, which the cases above already pin without a frozen model.
  const markedVariants: readonly Variant[] = [
    { name: "story input", request: () => ({ input: storyInput }) },
    { name: "story input streaming", request: () => ({ input: storyInput, onChunk }) },
    { name: "story input recovery", request: () => ({ input: storyInput, recoveryInput: "Return valid JSON.", completeRejectedDraft: { content: draft, complete: true } }) },
    { name: "story input json_schema contract", request: (type) => ({ input: storyInput, responseContract: contract("json_schema", false, type) }) },
    { name: "plain", request: () => ({}) }
  ];
  for (const priced of [true, false]) {
    for (const variant of markedVariants) {
      it(`canonical openrouter: ${variant.name}, ${priced ? "cache-write price" : "automatic cache"}`, async () => {
        const target = { ...profile("openrouter"), dialectRevision: 4 as const, ...(priced ? { cacheMarkerModel: "vendor/model-a" } : {}) };
        expect(await dispatched(target, () => serializeProviderRequest(target, { ...base, ...variant.request("openrouter") } as never, variant.options)))
          .toMatchSnapshot();
      });
    }
  }
  it("legacy openrouter: story input, cache-write price", async () => {
    const target = { ...profile("openrouter"), dialectRevision: 4 as const, cacheMarkerModel: "vendor/model-a" };
    expect(await dispatched(target, () => serializeLegacyProviderRequest(target, { ...base, input: storyInput } as ProviderRequest))).toMatchSnapshot();
  });
});
