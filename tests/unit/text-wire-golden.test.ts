import { describe, expect, it } from "vitest";
import {
  sendPreparedProviderRequest,
  type ProviderRequest,
  type ProviderTransport,
  type TextProviderProfile
} from "../../packages/story-engine/src/providers.js";
import {
  serializeLegacyProviderRequest,
  serializeProviderRequest,
  type ProviderRequestSerializationOptions
} from "../../packages/story-engine/src/provider-request.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";

/**
 * Pins the exact request bytes, endpoint and headers of every text wire dialect.
 * A validated draft is bound to the hash of the request that produced it, so a
 * refactor of the provider layer must not change any value recorded here.
 */
const PROVIDER_TYPES = ["lmstudio", "openrouter", "openai_compatible", "manifest"] as const;

const BASE_URLS: Record<(typeof PROVIDER_TYPES)[number], string> = {
  lmstudio: "http://lmstudio.test:1234/v1",
  openrouter: "https://openrouter.ai/api/v1",
  openai_compatible: "http://compatible.test:8080",
  manifest: "https://manifest.test/v1"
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

const base = { systemPrompt: "You are the narrator.", input: "{\"current_turn_input\":\"Open the door.\"}" };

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

async function record(providerType: (typeof PROVIDER_TYPES)[number], variant: Variant, legacy: boolean) {
  const target = profile(providerType);
  try {
    const request = { ...base, ...variant.request(providerType) };
    const prepared = legacy
      ? serializeLegacyProviderRequest(target, request as ProviderRequest, variant.options)
      : serializeProviderRequest(target, request as never, variant.options);
    const seen: Array<{ url: string; headers: unknown; body: unknown }> = [];
    await sendPreparedProviderRequest(target, prepared, capturingTransport(seen), undefined, "campaign-session");
    return {
      body: prepared.body,
      payloadHash: prepared.payloadHash,
      lmStudioChatCompletions: prepared.lmStudioChatCompletions ?? false,
      url: seen[0]?.url,
      headers: seen[0]?.headers,
      sentPreparedBody: seen[0]?.body === prepared.body
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

describe("text wire golden requests", () => {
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
