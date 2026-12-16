import { describe, expect, it } from "vitest";
import { providerTypeSchema } from "../../packages/contracts/src/generation.js";
import {
  TEXT_PROVIDER_TYPES,
  acceptsResponseContracts,
  acceptsResponseContractsV1,
  modelAcceptsSampling,
  textProviderCapabilities,
  type ResponseContractProviderType
} from "../../packages/contracts/src/text-provider-capabilities.js";
import { enteredModelPrice, enteredPriceCost, pricePerMillionTokens, pricePerToken, takesEnteredPrices, withoutModelPrices } from "../../packages/contracts/src/model-prices.js";
import { resolveResponseFormatEligibility, resolveResponseFormatEligibilityV2 } from "../../packages/application/src/providers/response-format.js";
import { providerSamplingSettings } from "../../packages/client-core/src/provider-capabilities.js";
import { textWireDialect } from "../../packages/story-engine/src/providers/text/wires.js";

const CONTRACT_TYPES = ["openrouter", "openai_compatible", "lmstudio"] as const satisfies readonly ResponseContractProviderType[];

/**
 * The rule as it was written against provider type names, before the declaration existed, with one change: since
 * issue 334 an OpenAI-compatible model list that states no parameters no longer blocks a schema, as on LM Studio.
 */
function eligibilityBeforeDeclaration(providerType: string, supportedParameters: readonly string[] | null | undefined) {
  if (providerType === "openrouter" && !supportedParameters) return "unknown:missing_metadata";
  if (supportedParameters && !supportedParameters.includes("response_format")) return "unsupported:not_advertised";
  if (providerType === "openrouter" && !supportedParameters?.includes("structured_outputs")) return "unsupported:not_advertised";
  return supportedParameters ? "advertised:missing_verification" : "unknown:missing_verification";
}

const ADVERTISEMENTS: ReadonlyArray<readonly string[] | null | undefined> = [
  undefined, null, [], ["temperature"], ["response_format"], ["structured_outputs"], ["response_format", "structured_outputs"],
  ["response_format", "structured_outputs", "temperature"]
];

describe("text provider capability declarations", () => {
  it("declares every text provider type and no image provider type", () => {
    expect([...TEXT_PROVIDER_TYPES].sort()).toEqual(["anthropic", "lmstudio", "manifest", "openai", "openai_compatible", "openrouter"]);
    for (const providerType of providerTypeSchema.options) {
      expect(textProviderCapabilities(providerType) !== null).toBe(!providerType.startsWith("sogni"));
    }
    expect(textProviderCapabilities("constructor")).toBeNull();
  });

  it("restricts Manifest, Anthropic and OpenAI response contracts to version 2", () => {
    for (const providerType of providerTypeSchema.options) {
      expect(acceptsResponseContractsV1(providerType)).toBe((CONTRACT_TYPES as readonly string[]).includes(providerType));
      expect(acceptsResponseContracts(providerType)).toBe((CONTRACT_TYPES as readonly string[]).includes(providerType)
        || providerType === "anthropic" || providerType === "openai" || providerType === "manifest");
    }
  });

  it("selects the same wire dialect as the provider type comparison did", () => {
    for (const providerType of providerTypeSchema.options) {
      for (const strictSchema of [false, true]) {
        expect(textWireDialect(providerType, strictSchema)).toBe(providerType === "anthropic" ? "anthropic_messages"
          : providerType === "openai" ? "openai_responses"
          : providerType === "lmstudio" && !strictSchema ? "lmstudio_native" : "openai_chat");
      }
    }
  });

  it("gives every eligibility answer the provider type comparison gave", () => {
    for (const providerType of CONTRACT_TYPES) {
      for (const supportedParameters of ADVERTISEMENTS) {
        const advertisement = supportedParameters === undefined ? null : { supportedParameters, discoveredAt: "2026-12-01T00:00:00.000Z" };
        const shared = {
          advertisement, providerType, endpointIdentity: "endpoint", model: "vendor/model-a", routeConfigHash: "b".repeat(64),
          schemaHash: "c".repeat(64), streaming: false, now: "2026-12-12T00:00:00.000Z", verifications: []
        };
        const expected = eligibilityBeforeDeclaration(providerType, supportedParameters);
        const v1 = resolveResponseFormatEligibility({ ...shared, adapterProtocol: "text-schema-adapter-v1", operation: "story" });
        const v2 = resolveResponseFormatEligibilityV2({ ...shared, adapterProtocol: "text-schema-adapter-v2", operation: "story" });
        expect(`${v1.status}:${v1.reason}`, `${providerType} ${JSON.stringify(supportedParameters)}`).toBe(expected);
        expect(`${v2.status}:${v2.reason}`, `${providerType} ${JSON.stringify(supportedParameters)}`).toBe(expected);
      }
    }
  });

  it("binds verifications to routes only for OpenRouter", () => {
    for (const providerType of CONTRACT_TYPES) {
      expect(textProviderCapabilities(providerType)?.responseContracts?.routedBySlug).toBe(providerType === "openrouter");
    }
  });

  it("never offers reasoning as an answer source", () => {
    for (const providerType of TEXT_PROVIDER_TYPES) {
      const contracts = textProviderCapabilities(providerType)?.responseContracts;
      if (contracts) expect(contracts, providerType).not.toHaveProperty("answerInReasoningField");
    }
  });

  it("declares JSON Schema as the only mode LM Studio enforces", () => {
    expect(textProviderCapabilities("lmstudio")?.responseContracts?.enforcedModes).toEqual(["json_schema"]);
    expect(textProviderCapabilities("lmstudio")?.responseContracts?.modelEvidence).toBe("probe");
  });

  it("takes a verification record as the evidence on every contract type but OpenRouter, whose model list is the evidence", () => {
    for (const providerType of TEXT_PROVIDER_TYPES) {
      const contracts = textProviderCapabilities(providerType)?.responseContracts;
      if (contracts) expect(contracts.modelEvidence, providerType).toBe(providerType === "openrouter" ? "advertised_parameters" : "probe");
    }
  });

  it("offers a temperature setting on every text provider type that accepts one, and on no other", () => {
    for (const providerType of providerTypeSchema.options) {
      expect(providerSamplingSettings(providerType).temperature).toBe(!providerType.startsWith("sogni") && providerType !== "anthropic");
    }
  });

  it("sends a temperature to OpenAI models of the families that take one, and to no other OpenAI model", () => {
    for (const model of ["gpt-4o", "gpt-4o-mini-2024-07-18", "gpt-4.1", "gpt-4-turbo", "gpt-4", "gpt-3.5-turbo", "chatgpt-4o-latest", "ft:gpt-4o-mini:org::id", " GPT-4.1 "]) {
      expect(modelAcceptsSampling("openai", model), model).toBe(true);
      expect(providerSamplingSettings("openai", model).temperature, model).toBe(true);
    }
    for (const model of ["gpt-5", "gpt-5.5", "gpt-6.3-astra", "o1", "o3-mini", "o4-mini", "gpt-40", "vendor/gpt-4o", "", "unknown-model"]) {
      expect(modelAcceptsSampling("openai", model), model).toBe(false);
      expect(providerSamplingSettings("openai", model).temperature, model).toBe(false);
    }
    // Other provider types follow their declaration whatever the model.
    expect(modelAcceptsSampling("openrouter", "o3-mini")).toBe(true);
    expect(modelAcceptsSampling("anthropic", "gpt-4o")).toBe(false);
    expect(modelAcceptsSampling("sogni", "gpt-4o")).toBe(false);
  });

  it("declares OpenAI as a Responses provider with verified JSON Schema contracts and input that includes the cache", () => {
    expect(textProviderCapabilities("openai")).toMatchObject({
      dialects: { standard: "openai_responses", strictSchema: "openai_responses" },
      sampling: { temperature: true, models: "openai_sampling_families" }, promptCache: "automatic",
      // Only a JSON Schema contract is accepted, and only a verification record shows that a model accepts one.
      responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: [], routedBySlug: false },
      usage: { inputIncludesCachedTokens: true }, chatCompletions: null
    });
  });

  it("declares the current Chat Completions fields for OpenRouter only, and none for Anthropic", () => {
    expect(textProviderCapabilities("openrouter")?.chatCompletions).toEqual({ tokenLimitField: "max_completion_tokens", streamUsageOption: false });
    for (const providerType of ["lmstudio", "openai_compatible", "manifest"]) {
      expect(textProviderCapabilities(providerType)?.chatCompletions, providerType).toEqual({ tokenLimitField: "max_tokens", streamUsageOption: true });
    }
    expect(textProviderCapabilities("anthropic")?.chatCompletions).toBeNull();
  });

  it("takes entered prices on Anthropic and OpenAI only, and keeps the prices a provider reports elsewhere", () => {
    for (const providerType of providerTypeSchema.options) {
      expect(takesEnteredPrices(providerType), providerType).toBe(providerType === "anthropic" || providerType === "openai");
    }
    expect(textProviderCapabilities("openrouter")?.prices).toBe("reported");
    expect(textProviderCapabilities("manifest")?.prices).toBe("listed");
    expect(textProviderCapabilities("lmstudio")?.prices).toBe("none");
  });

  it("keeps entered prices exact between the editor's unit and the stored unit", () => {
    expect(pricePerToken("3")).toBe("0.000003");
    expect(pricePerToken("0.30")).toBe("0.0000003");
    expect(pricePerToken("3.75")).toBe("0.00000375");
    expect(pricePerToken("0")).toBe("0");
    for (const invalid of ["", "-1", "1e-7", "abc", "1.", "1234567890123"]) expect(pricePerToken(invalid), invalid).toBeNull();
    expect(pricePerMillionTokens("0.00000375")).toBe("3.75");
    expect(pricePerMillionTokens("0.0000003")).toBe("0.3");
    expect(pricePerMillionTokens("0")).toBe("0");
  });

  it("costs entered prices without charging cached input twice", () => {
    const price = { input: "0.000003", output: "0.000015", cacheRead: "0.0000003", cacheWrite: "0.00000375" };
    expect(enteredPriceCost(price, { inputTokens: 1000, outputTokens: 5, cachedInputTokens: 900, cacheWriteInputTokens: 90 }))
      .toEqual({ amount: "0.0007125", currency: "USD" });
    expect(enteredPriceCost(price, { inputTokens: 0 })).toBeNull();
    expect(enteredPriceCost(price, { outputTokens: 0 })).toBeNull();
    expect(enteredPriceCost(price, { inputTokens: 0, outputTokens: 0 })).toEqual({ amount: "0", currency: "USD" });
    // Cache counts larger than the prompt are not a usage a cost can be read from.
    expect(enteredPriceCost(price, { inputTokens: 10, outputTokens: 5, cachedInputTokens: 11 })).toBeNull();
    expect(enteredModelPrice("anthropic", { modelPrices: { m: price } }, "m")).toEqual(price);
    expect(enteredModelPrice("openrouter", { modelPrices: { m: price } }, "m")).toBeNull();
    expect(enteredModelPrice("anthropic", { modelPrices: { m: { input: "free" } } }, "m")).toBeNull();
    expect(withoutModelPrices({ streaming: true, modelPrices: { m: price } })).toEqual({ streaming: true });
  });

  it("declares Anthropic as a Messages provider with no sampling settings and input counted apart from cache", () => {
    expect(textProviderCapabilities("anthropic")).toMatchObject({
      dialects: { standard: "anthropic_messages", strictSchema: "anthropic_messages" },
      sampling: { temperature: false }, promptCache: "explicit",
      // A JSON Schema is the only enforced mode, and only a verification record shows that a model accepts one.
      responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: [], routedBySlug: false },
      usage: { inputIncludesCachedTokens: false }
    });
  });
});
