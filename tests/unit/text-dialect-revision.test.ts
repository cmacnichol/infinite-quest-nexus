import { describe, expect, it, vi } from "vitest";
import { readFrozenDialectRevision } from "../../packages/application/src/memory/generation-context.js";
import {
  CURRENT_TEXT_DIALECT_REVISION, FIRST_TEXT_DIALECT_REVISION, TEXT_DIALECT_REVISIONS, isTextDialectRevision,
  type TextDialectRevision
} from "../../packages/contracts/src/text-provider-capabilities.js";
import type { ProviderRequest, TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import type { TextWire } from "../../packages/story-engine/src/providers/text/wire.js";

/**
 * A second revision that exists only in this file: every wire writes one more field under it. It stands for any
 * later change to request bytes, so the tests can show that a job keeps the bytes of the revision it froze.
 */
const SECOND = 2 as TextDialectRevision;
vi.mock("../../packages/story-engine/src/providers/text/wires.js", async (original) => {
  const actual = await original<typeof import("../../packages/story-engine/src/providers/text/wires.js")>();
  const revised = (wire: TextWire): TextWire => ({
    ...wire,
    buildPayload: (input) => ({ ...wire.buildPayload(input), ...((input.revision as number) === 2 ? { second_revision: true } : {}) }),
    buildLegacyPayload: (input) => ({ ...wire.buildLegacyPayload(input), ...((input.revision as number) === 2 ? { second_revision: true } : {}) })
  });
  return { ...actual, textWireFor: (...args: Parameters<typeof actual.textWireFor>) => revised(actual.textWireFor(...args)) };
});

const { resolveDialectRevision, serializeLegacyProviderRequest, serializeProviderRequest } =
  await import("../../packages/story-engine/src/provider-request.js");
const { canonicalRequest } = await import("../../packages/story-engine/src/providers/text/prepared.js");

const profile: TextProviderProfile = {
  providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/model-a",
  contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key", configuration: {}
};
const request = { systemPrompt: "You are the narrator.", input: "{\"current_turn_input\":\"Open the door.\"}" };

describe("frozen dialect revision", () => {
  it("names the first revision as current until a wire changes its bytes", () => {
    expect(TEXT_DIALECT_REVISIONS).toEqual([1]);
    expect(FIRST_TEXT_DIALECT_REVISION).toBe(1);
    expect(CURRENT_TEXT_DIALECT_REVISION).toBe(TEXT_DIALECT_REVISIONS.at(-1));
    expect(isTextDialectRevision(1)).toBe(true);
    for (const value of [0, 2, "1", null, undefined, 1.5]) expect(isTextDialectRevision(value)).toBe(false);
  });

  it("reads a job from an earlier build as the first revision", () => {
    for (const options of [undefined, null, "text", {}, { contextLayout: "stable-prefix-v1" }]) {
      expect(readFrozenDialectRevision(options)).toBe(FIRST_TEXT_DIALECT_REVISION);
    }
    expect(readFrozenDialectRevision({ dialectRevision: 1 })).toBe(1);
  });

  it("refuses a revision this build does not know", () => {
    for (const dialectRevision of [2, 0, "1", null, undefined, { version: 1 }]) {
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
  const first = serializeProviderRequest(profile, request);

  it("writes the same bytes with no revision and with the first revision", () => {
    expect(first.body).not.toContain("second_revision");
    expect(serializeProviderRequest({ ...profile, dialectRevision: 1 }, request)).toEqual(first);
    expect(serializeProviderRequest(profile, { ...request, dialectRevision: 1 })).toEqual(first);
  });

  it("writes the later bytes only for work that froze the later revision", () => {
    const fromProfile = serializeProviderRequest({ ...profile, dialectRevision: SECOND }, request);
    const fromRequest = serializeProviderRequest(profile, { ...request, dialectRevision: SECOND });
    expect(JSON.parse(fromProfile.body)).toEqual({ ...JSON.parse(first.body), second_revision: true });
    expect(fromRequest).toEqual(fromProfile);
    expect(fromProfile.payloadHash).not.toBe(first.payloadHash);
    // The earlier job is unaffected by the later revision existing.
    expect(serializeProviderRequest(profile, request)).toEqual(first);
  });

  it("carries the revision through the legacy serializer", () => {
    const legacy = serializeLegacyProviderRequest(profile, request as ProviderRequest);
    expect(legacy.body).not.toContain("second_revision");
    expect(JSON.parse(serializeLegacyProviderRequest({ ...profile, dialectRevision: SECOND }, request as ProviderRequest).body))
      .toEqual({ ...JSON.parse(legacy.body), second_revision: true });
  });

  it("keeps the revision when a dispatched request is made canonical", () => {
    expect(canonicalRequest({ ...request, dialectRevision: SECOND } as ProviderRequest).dialectRevision).toBe(SECOND);
    expect(canonicalRequest(request as ProviderRequest)).not.toHaveProperty("dialectRevision");
  });
});
