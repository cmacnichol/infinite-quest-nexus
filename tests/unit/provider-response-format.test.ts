import { describe, expect, it } from "vitest";
import {
  resolveResponseFormatEligibility,
  resolveResponseFormatEligibilityV2,
  selectResponseFormat
} from "../../packages/application/src/providers/response-format.js";

const now = "2026-09-18T12:00:00.000Z";
const record = {
  version: 1 as const,
  providerType: "openrouter" as const,
  endpointIdentity: "endpoint-hash",
  model: "openrouter/model",
  routeConfigHash: "route-hash",
  adapterProtocol: "text-schema-adapter-v1" as const,
  operation: "story" as const,
  schemaHash: "schema-hash",
  streaming: false,
  verifiedAt: "2026-09-17T12:00:00.000Z",
  expiresAt: "2026-09-19T12:00:00.000Z",
  providerRoutingSlugs: [],
  nativeOpenTrackerObjects: true
};

describe("response-format eligibility", () => {
  it("matches a V1 compatible probe at the effective API root while retaining the configured route identity", () => {
    const evidence = { ...record, providerType: "openai_compatible" as const, visibleAnswer: true as const };
    const input = { ...evidence, endpointIdentity: "implicit-root", apiRootIdentity: evidence.endpointIdentity, advertisement: null, now, verifications: [evidence] };
    expect(resolveResponseFormatEligibility(input)).toMatchObject({ status: "verified", verification: { endpointIdentity: input.endpointIdentity } });
    expect(resolveResponseFormatEligibility({ ...input, apiRootIdentity: "other" }).status).toBe("unknown");
    expect(resolveResponseFormatEligibility({ ...input, routeConfigHash: "other" }).status).toBe("unknown");
    const lmStudio = { ...evidence, providerType: "lmstudio" as const };
    expect(resolveResponseFormatEligibility({ ...input, providerType: lmStudio.providerType, verifications: [lmStudio] }).status).toBe("unknown");
  });

  it("qualifies LM Studio without advertising only when the current exact tuple was probed", () => {
    const evidence = { ...record, visibleAnswer: true as const, version: 2 as const, providerType: "lmstudio" as const, adapterProtocol: "text-schema-adapter-v2" as const };
    const input = { ...evidence, advertisement: null, now, verifications: [evidence] };
    expect(resolveResponseFormatEligibilityV2(input)).toMatchObject({ status: "verified" });
    for (const change of [{ endpointIdentity: "other" }, { streaming: true }, { schemaHash: "other" },
      { now: evidence.expiresAt }, { model: "another-model" }]) {
      expect(resolveResponseFormatEligibilityV2({ ...input, ...change }).status).toBe("unknown");
    }
    expect(resolveResponseFormatEligibilityV2({ ...input, advertisement: { supportedParameters: [], discoveredAt: now } }))
      .toMatchObject({ status: "unsupported", reason: "not_advertised" });
  });

  it("ignores malformed advertisements consistently when reporting missing evidence", () => {
    for (const supportedParameters of [["response_format", ""], ["x".repeat(129)], Array(129).fill("response_format")]) {
      const input = { ...record, advertisement: { supportedParameters, discoveredAt: now }, now, verifications: [] };
      expect(resolveResponseFormatEligibility(input)).toMatchObject({ status: "unknown", reason: "missing_metadata" });
      expect(resolveResponseFormatEligibilityV2({
        ...input, providerType: "openai_compatible", adapterProtocol: "text-schema-adapter-v2"
      })).toMatchObject({ status: "unknown", reason: "missing_verification" });
    }
  });

  it("requires both advertisement and an exact current operator record before schema mode", () => {
    const verified = resolveResponseFormatEligibility({
      advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now },
      providerType: "openrouter", endpointIdentity: "endpoint-hash", model: "openrouter/model",
      routeConfigHash: "route-hash", adapterProtocol: "text-schema-adapter-v1", operation: "story",
      schemaHash: "schema-hash", streaming: false, now, verifications: [record]
    });
    expect(verified).toMatchObject({ status: "verified", reason: "verified" });
    expect(selectResponseFormat("auto", verified)).toBe("json_schema");
  });

  it("fails closed for aliases and OpenRouter advertisements without structured-output support", () => {
    const base = { advertisement: { supportedParameters: ["response_format"], discoveredAt: now }, providerType: "openrouter" as const, endpointIdentity: "endpoint-hash", model: "openrouter/model", routeConfigHash: "route-hash", adapterProtocol: "text-schema-adapter-v1" as const, operation: "story" as const, schemaHash: "schema-hash", streaming: false, now, verifications: [] };
    expect(resolveResponseFormatEligibility(base)).toMatchObject({ status: "unsupported", reason: "not_advertised" });
    expect(resolveResponseFormatEligibility({ ...base, model: "@preset", advertisement: null })).toMatchObject({ status: "unknown", reason: "unresolved_model" });
  });

  it("keeps unverified metadata advisory and required policy unavailable", () => {
    const unknown = resolveResponseFormatEligibility({
      advertisement: null, providerType: "openrouter", endpointIdentity: "endpoint-hash", model: "openrouter/model",
      routeConfigHash: "route-hash", adapterProtocol: "text-schema-adapter-v1", operation: "story",
      schemaHash: "schema-hash", streaming: false, now, verifications: []
    });
    expect(unknown).toMatchObject({ status: "unknown", reason: "missing_metadata" });
    expect(selectResponseFormat("auto", unknown)).toBe("json_object");
    expect(selectResponseFormat("required", unknown)).toBe("unavailable");
    expect(selectResponseFormat("legacy", unknown)).toBe("legacy");
  });

  it("uses current exact evidence and rejects every tuple mismatch, aliases, and incompatible story trackers", () => {
    const input = {
      advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now },
      providerType: "openrouter" as const, endpointIdentity: "endpoint-hash", model: "openrouter/model",
      routeConfigHash: "route-hash", adapterProtocol: "text-schema-adapter-v1" as const, operation: "story" as const,
      schemaHash: "schema-hash", streaming: false, now, verifications: [{ ...record, expiresAt: "2026-09-17T12:00:00.000Z" }, record]
    };
    expect(resolveResponseFormatEligibility(input)).toMatchObject({ status: "verified" });
    for (const change of [
      { operation: "choices" as const }, { streaming: true }, { schemaHash: "other" },
      { adapterProtocol: "other" as never }, { endpointIdentity: "other" }, { routeConfigHash: "other" },
      { providerType: "openai_compatible" as const }, { model: "other-model" }
    ]) expect(resolveResponseFormatEligibility({ ...input, ...change })).toMatchObject({ status: "advertised" });
    expect(resolveResponseFormatEligibility({ ...input, model: "openrouter/auto" })).toMatchObject({ status: "unknown", reason: "unresolved_model" });
    expect(resolveResponseFormatEligibility({ ...input, advertisement: { supportedParameters: [], discoveredAt: now } })).toMatchObject({ status: "unsupported", reason: "not_advertised" });
    expect(resolveResponseFormatEligibility({ ...input, advertisement: null })).toMatchObject({ status: "unknown", reason: "missing_metadata" });
    expect(resolveResponseFormatEligibility({ ...input, nativeOpenTrackerObjects: false })).toMatchObject({ status: "unsupported", reason: "schema_incompatible" });
    expect(resolveResponseFormatEligibility({ ...input, operation: "choices", nativeOpenTrackerObjects: false })).toMatchObject({ status: "advertised" });
    expect(selectResponseFormat(undefined, { status: "unknown", reason: "missing_metadata", verification: null })).toBe("legacy");
  });

  it("reports expired verification when the exact tuple has passed its expiry and ignores future evidence", () => {
    const input = {
      advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now },
      providerType: "openrouter" as const, endpointIdentity: "endpoint-hash", model: "openrouter/model",
      routeConfigHash: "route-hash", adapterProtocol: "text-schema-adapter-v1" as const, operation: "story" as const,
      schemaHash: "schema-hash", streaming: false, verifications: [record]
    };
    expect(resolveResponseFormatEligibility({ ...input, now: "2026-09-19T12:00:00.000Z" })).toMatchObject({ status: "advertised", reason: "expired" });
    expect(resolveResponseFormatEligibility({ ...input, now: "2026-09-16T00:00:00.000Z" })).toMatchObject({ status: "advertised", reason: "expired" });
  });
});


it("preserves explicit safe provider evidence when wrapping a prepared response failure", async () => {
  const { PreparedResponseContractError } = await import("../../packages/story-engine/src/provider-response-format.js");
  const { captureProviderFailure } = await import("../../packages/story-engine/src/provider-failure-diagnostics.js");
  const providerFailure = captureProviderFailure({ source: "http_error", httpStatus: 429, headers: null, body: {}, bodyStatus: "parsed", observedAt: new Date(now), knownProviderNames: [], successfulResponseStarted: false, emittedOutput: false });
  const wrapped = new PreparedResponseContractError(Object.assign(new Error("private"), { providerFailure }), { body: "{}", payloadHash: "hash" });
  expect(wrapped.providerFailure).toEqual(providerFailure);
  expect(wrapped.message).not.toContain("private");
});
