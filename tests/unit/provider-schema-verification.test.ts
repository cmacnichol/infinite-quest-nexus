import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSchemaVerificationFile } from "../../services/runtime/src/provider-schema-verification.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { getProviderOutputSchemaV2, openAiOutputSchemaVersions, openAiSchemaIssues, stableJsonHash } from "../../packages/contracts/src/provider-output-schema.js";
import { prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { capabilityRouteConfigHash } from "../../packages/contracts/src/provider-capability-identity.js";
import { resolveResponseContractAdmission } from "../../packages/application/src/providers/response-format.js";
const now = "2026-09-18T12:00:00.000Z";
const digest = "a".repeat(64);
const valid = {
  version: 1,
  providerType: "openrouter",
  endpointIdentity: digest,
  model: "openai/gpt-4o",
  routeConfigHash: "b".repeat(64),
  adapterProtocol: "text-schema-adapter-v1",
  operation: "story",
  schemaHash: "c".repeat(64),
  streaming: false,
  verifiedAt: "2026-09-17T12:00:00.000Z",
  expiresAt: "2026-09-19T12:00:00.000Z",
  providerRoutingSlugs: ["openai/gpt-4o"],
  nativeOpenTrackerObjects: true
} as const;
const directories: string[] = [];
function file(value: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "schema-verification-"));
  directories.push(directory);
  const path = join(directory, "records.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}
function rawFile(value: string) {
  const directory = mkdtempSync(join(tmpdir(), "schema-verification-"));
  directories.push(directory);
  const path = join(directory, "records.json");
  writeFileSync(path, value);
  return path;
}
function load(path: string | undefined) { return loadSchemaVerificationFile(path, { now: () => Date.parse(now) }); }
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
describe("schema verification file", () => {
  it("binds Manifest verification to an observed upstream and one exact named operation", () => {
    const record = { ...valid, version: 2, providerType: "manifest", model: "local/writer", providerRoutingSlugs: [],
      adapterProtocol: "text-schema-adapter-v2", manifestUpstreamHash: "e".repeat(64), visibleAnswer: true } as const;
    const capabilities = createProviderResponseFormatCapabilities(load(file([record])));
    const input = { ...record, advertisement: null, now };
    const result = capabilities.eligibilityV2(input);
    expect(result).toMatchObject({ status: "verified", verification: { manifestUpstreamHash: record.manifestUpstreamHash } });
    expect(result.verification).not.toHaveProperty("visibleAnswer");
    expect(capabilities.eligibilityV2({ ...input, endpointIdentity: "implicit", apiRootIdentity: record.endpointIdentity }))
      .toMatchObject({ status: "verified", verification: { endpointIdentity: "implicit" } });
    const conflicting = createProviderResponseFormatCapabilities(load(file([record,
      { ...record, streaming: true, manifestUpstreamHash: digest }])));
    expect(conflicting.eligibilityV2(input).status).not.toBe("verified");
    for (const change of [{ model: "auto" }, { model: "other/writer" }, { endpointIdentity: "other" }, { streaming: true },
      { operation: "choices" as const }, { schemaHash: "other" }, { routeConfigHash: "other" }, { now: valid.expiresAt }]) {
      expect(capabilities.eligibilityV2({ ...input, ...change }).status).not.toBe("verified");
    }
    for (const change of [{ model: "auto" }, { manifestUpstreamHash: undefined }, { manifestUpstreamHash: "bad" },
      { visibleAnswer: undefined }, { providerType: "openai_compatible" }, { version: 1, adapterProtocol: "text-schema-adapter-v1" }]) {
      expect(() => load(file([{ ...record, ...change }]))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
    }
  });

  it("loads native cast evidence only for a nonstream tracking check and requires the semantic probe", () => {
    const record = { ...valid, version: 2, providerType: "openai", providerRoutingSlugs: [], model: "gpt-4o",
      adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery", schemaHash: openAiOutputSchemaVersions("cast_discovery")[1]!.schemaHash } as const;
    const eligible = (entry: unknown) => createProviderResponseFormatCapabilities(load(file([entry])))
      .eligibilityV2({ ...record, advertisement: null, now });
    expect(eligible(record)).toMatchObject({ reason: "missing_verification" });
    const proven = { ...record, castEvidence: true };
    expect(eligible(proven).status).toBe("verified");
    expect(eligible(proven).verification).not.toHaveProperty("castEvidence");
    for (const invalid of [{ ...proven, castEvidence: false }, { ...proven, streaming: true }, { ...proven, operation: "story" }]) {
      expect(() => load(file([invalid]))).toThrow("invalid");
    }
  });
  it.each((["openai", "openai_compatible", "openrouter"] as const).flatMap(providerType => [
    { versions: [0], policy: "strict", selected: 0 }, { versions: [1], policy: "sentence_v2", selected: 1 },
    { versions: [0, 1], policy: "sentence_v2", selected: 1 }, { versions: [], policy: null, selected: null },
    { versions: [0, 1], policy: null, selected: null, historical: true }
  ].map(row => ({ historical: false, ...row, providerType }))))("prepares $providerType tracking for $versions (historical $historical)", async ({ versions, policy, selected, providerType, historical }) => {
    const schemas = providerType === "openai" ? openAiOutputSchemaVersions("cast_discovery")
      : [getProviderOutputSchemaV2("cast_discovery"), getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v2")];
    const model = providerType === "openrouter" ? "openai/gpt-4o" : "gpt-4o";
    const registry = load(file(versions.map(index => ({ ...valid, version: 2, providerType, providerRoutingSlugs: providerType === "openrouter" ? ["openai"] : [],
      ...(providerType === "openai_compatible" ? { visibleAnswer: true } : {}),
      routeConfigHash: capabilityRouteConfigHash({}), model, adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery",
      schemaHash: schemas[index]!.schemaHash, ...(historical ? {} : { castEvidence: true }) }))));
    const id = "11111111-1111-4111-8111-111111111111";
    const prepare = () => prepareCastDiscoveryExecution({ ownerUserId: id,
      execution: { id, name: "Fixture", providerRole: "text", providerType, model,
        contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000, configuration: {},
        executionRevision: "revision", authorityRevision: "authority", endpointIdentity: digest,
        textSelection: { kind: "model", modelId: model }, async execute() { throw new Error("Unexpected paid call"); } },
      ports: { async resolvePreset() { throw new Error("Unexpected preset"); }, async discoverModels() { return [{ id: model, responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now } }]; } },
      responseFormatCapabilities: createProviderResponseFormatCapabilities({ ...registry, now: () => Date.parse(now) }) });
    if (selected === null) {
      await expect(prepare()).rejects.toThrow();
      return;
    }
    const admission = (await prepare()).admission!;
    expect(admission.factPolicy ?? "strict").toBe(policy);
    expect(admission.frozenResponseContracts.contracts["cast_discovery:nonstream"]?.schemaVersion).toBe(schemas[selected]!.version);
  });
  it("loads immutable exact records and a digest derived from file bytes", () => {
    const result = load(file([valid]));
    expect(result.records).toEqual([valid]);
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.records)).toBe(true);
    expect(Object.isFrozen(result.records[0])).toBe(true);
    expect(Object.isFrozen(result.records[0]?.providerRoutingSlugs)).toBe(true);
  });
  it("keeps v2 catalog evidence separate from v1 and exposes it to the v2 capability gate", () => {
    const v2 = { ...valid, version: 2, adapterProtocol: "text-schema-adapter-v2", operation: "event_coverage", schemaHash: "d".repeat(64) };
    const loaded = load(file([valid, v2]));
    expect(loaded.records.map((record) => record.version)).toEqual([1, 2]);
    const result = createProviderResponseFormatCapabilities({ records: loaded.records, registryDigest: loaded.digest, now: () => Date.parse(now) })
      .eligibilityV2({ advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now }, providerType: "openrouter",
        endpointIdentity: digest, model: valid.model, routeConfigHash: valid.routeConfigHash, adapterProtocol: "text-schema-adapter-v2",
        operation: "event_coverage", schemaHash: "d".repeat(64), streaming: false, now });
    expect(result).toMatchObject({ status: "verified", verification: { version: 2, operation: "event_coverage" } });
    const storyV2 = { ...valid, version: 2 as const, adapterProtocol: "text-schema-adapter-v2" as const };
    const v1Only = createProviderResponseFormatCapabilities({ records: [valid], now: () => Date.parse(now) });
    expect(v1Only.eligibilityV2({ advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now }, providerType: "openrouter",
      endpointIdentity: digest, model: valid.model, routeConfigHash: valid.routeConfigHash, adapterProtocol: "text-schema-adapter-v2",
      operation: "story", schemaHash: valid.schemaHash, streaming: false, now })).toMatchObject({ reason: "missing_verification" });
    const v2Only = createProviderResponseFormatCapabilities({ records: [storyV2], now: () => Date.parse(now) });
    expect(v2Only.eligibility({ advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now }, providerType: "openrouter",
      endpointIdentity: digest, model: valid.model, routeConfigHash: valid.routeConfigHash, adapterProtocol: "text-schema-adapter-v1",
      operation: "story", schemaHash: valid.schemaHash, streaming: false, now })).toMatchObject({ reason: "missing_verification" });
  });
  it("carries a file-loaded exact Story v2 record into direct-model admission", () => {
    const story = getProviderOutputSchemaV2("story");
    const v2 = { ...valid, version: 2, adapterProtocol: "text-schema-adapter-v2", operation: "story", schemaHash: story.schemaHash };
    const loaded = load(file([v2]));
    const capabilities = createProviderResponseFormatCapabilities({ records: loaded.records, registryDigest: loaded.digest, now: () => Date.parse(now) });
    const admission = resolveResponseContractAdmission({ selection: { kind: "model", modelId: valid.model }, directEligibility: () => capabilities.eligibilityV2({
      advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: now }, providerType: "openrouter",
      endpointIdentity: digest, model: valid.model, routeConfigHash: valid.routeConfigHash, adapterProtocol: "text-schema-adapter-v2",
      operation: "story", schemaHash: story.schemaHash, streaming: false, now, nativeOpenTrackerObjects: true
    }) });
    expect(admission).toMatchObject({ basis: "model_verified", verification: { version: 2, schemaHash: story.schemaHash, operation: "story" } });
  });
  it("loads a version 2 Anthropic record and admits its wire schema, and rejects a version 1 Anthropic record", () => {
    const schema = getProviderOutputSchemaV2("choices", "choices-v2-anthropic-wire");
    const record = { ...valid, version: 2, providerType: "anthropic", model: "claude-test-model", adapterProtocol: "text-schema-adapter-v2",
      operation: "choices", schemaHash: schema.schemaHash, providerRoutingSlugs: [], nativeOpenTrackerObjects: false };
    const registry = load(file([record]));
    expect(registry.records).toEqual([record]);
    const capabilities = createProviderResponseFormatCapabilities(registry);
    const eligible = (schemaHash: string) => capabilities.eligibilityV2({ advertisement: null, providerType: "anthropic", endpointIdentity: digest,
      model: "claude-test-model", routeConfigHash: "b".repeat(64), adapterProtocol: "text-schema-adapter-v2", operation: "choices", schemaHash, streaming: false, now });
    expect(eligible(schema.schemaHash)).toMatchObject({ status: "verified", reason: "verified" });
    expect(eligible(getProviderOutputSchemaV2("choices").schemaHash)).toMatchObject({ status: "unknown", reason: "missing_verification" });
    expect(() => load(file([{ ...valid, providerType: "anthropic", providerRoutingSlugs: [] }]))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
  });
  it("rejects restricted strict schemas even with exact file evidence for the fine-tune", () => {
    const model = "ft:gpt-4.1-mini:example:writer";
    const schema = openAiOutputSchemaVersions("choices")[0]!;
    const record = { ...valid, version: 2, providerType: "openai", model, adapterProtocol: "text-schema-adapter-v2",
      operation: "choices", schemaHash: schema.schemaHash, providerRoutingSlugs: [], nativeOpenTrackerObjects: false } as const;
    const capabilities = createProviderResponseFormatCapabilities(load(file([record])));
    expect(capabilities.eligibilityV2({ ...record, advertisement: null, now }))
      .toMatchObject({ status: "unsupported", reason: "schema_incompatible", verification: null });
    expect(capabilities.eligibilityV2({ ...record, advertisement: null, now, model: "gpt-4.1-mini" }))
      .toMatchObject({ status: "unknown", reason: "missing_verification" });
  });

  it("keeps a compatible strict shape eligible at the admission boundary only with the exact fine-tune's evidence", () => {
    // All current catalog entries contain restricted keywords. Test an unconstrained shape without registering it.
    const schema = { type: "object", properties: { covered: { type: "boolean" } }, required: ["covered"], additionalProperties: false };
    const model = "ft:gpt-4.1-mini:example:writer";
    expect(openAiSchemaIssues(schema, { model })).toEqual([]);
    const admission = (verifiedModel: string) => resolveResponseContractAdmission({
      selection: { kind: "model", modelId: model },
      directEligibility: () => ({ status: "verified", reason: "verified", verification: {
        ...valid, version: 2, providerType: "openai", model: verifiedModel, adapterProtocol: "text-schema-adapter-v2",
        operation: "scene_coverage", schemaHash: stableJsonHash(schema), providerRoutingSlugs: [], nativeOpenTrackerObjects: false
      } })
    });
    expect(() => admission("gpt-4.1-mini")).toThrow(/does not match the selected model/);
    expect(() => admission("ft:gpt-4.1-mini:example:other")).toThrow(/does not match the selected model/);
    expect(admission(model)).toMatchObject({ basis: "model_verified", mode: "json_schema",
      verification: { model, operation: "scene_coverage", schemaHash: stableJsonHash(schema) } });
  });

  it("loads a version 2 OpenAI record for a schema sent as it is or as a wire version, and rejects a version 1 OpenAI record", () => {
    for (const [operation, schema] of [["choices", getProviderOutputSchemaV2("choices", "choices-v2")], ["story", openAiOutputSchemaVersions("story")[0]!],
      ["continuity_review", openAiOutputSchemaVersions("continuity_review")[0]!],
      ["cast_discovery", openAiOutputSchemaVersions("cast_discovery")[0]!], ["cast_discovery", openAiOutputSchemaVersions("cast_discovery")[1]!]] as const) {
      const record = { ...valid, version: 2, providerType: "openai", model: "gpt-test-model", adapterProtocol: "text-schema-adapter-v2",
        operation, schemaHash: schema.schemaHash, providerRoutingSlugs: [], nativeOpenTrackerObjects: operation === "story",
        ...(operation === "cast_discovery" ? { castEvidence: true } : {}) };
      const registry = load(file([record]));
      expect(registry.records).toEqual([record]);
      const capabilities = createProviderResponseFormatCapabilities(registry);
      expect(capabilities.eligibilityV2({ advertisement: null, providerType: "openai", endpointIdentity: digest, model: "gpt-test-model",
        routeConfigHash: "b".repeat(64), adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming: false, now }))
        .toMatchObject({ status: "verified", reason: "verified" });
    }
    expect(() => load(file([{ ...valid, providerType: "openai", providerRoutingSlugs: [] }]))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
  });
  it("returns an empty immutable registry when no path is configured", () => expect(load(undefined)).toEqual({ records: [], digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }));
  it("loads expired records so the resolver can report expiry", () => expect(load(file([{ ...valid, expiresAt: "2026-09-18T11:59:59.999Z" }])).records[0]?.expiresAt).toBe("2026-09-18T11:59:59.999Z"));
  it("allows empty routing only for OpenAI-compatible records", () => expect(load(file([{ ...valid, providerType: "openai_compatible", providerRoutingSlugs: [] }])).records[0]?.providerRoutingSlugs).toEqual([]));
  it.each([
    { ...valid, ignored: "untrusted" }, { ...valid, endpointIdentity: "endpoint" }, { ...valid, endpointIdentity: [digest] }, { ...valid, operation: ["story"] }, { ...valid, routeConfigHash: "route" }, { ...valid, schemaHash: "schema" },
    { ...valid, model: " ".repeat(257) }, { ...valid, model: "provider/auto" }, { ...valid, providerRoutingSlugs: [] }, { ...valid, providerRoutingSlugs: ["not a route"] },
    { ...valid, verifiedAt: "2026-09-18T12:00:00.001Z" }, { ...valid, expiresAt: "2026-11-19T12:00:00.000Z" }, { ...valid, expiresAt: "not-a-date" },
    { ...valid, version: 2, adapterProtocol: "text-schema-adapter-v1" }, { ...valid, version: 1, adapterProtocol: "text-schema-adapter-v2" },
    { ...valid, version: 2, adapterProtocol: "text-schema-adapter-v2", operation: "not_a_catalog_operation" }
  ])("rejects malformed or unsafe records", (value) => expect(() => load(file([value]))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid."));
  it("rejects unreadable and oversized configured files with the same safe error", () => {
    const directory = mkdtempSync(join(tmpdir(), "schema-verification-")); directories.push(directory);
    const oversized = join(directory, "oversized.json"); writeFileSync(oversized, "[".padEnd(1_048_578, " "));
    expect(() => load(join(directory, "missing.json"))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
    expect(() => load(oversized)).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
  });
  it("accepts exactly one MiB and 1,000 records, then rejects either bound when exceeded", () => {
    const exactMiB = JSON.stringify([valid]);
    expect(exactMiB.length).toBeLessThan(1_048_576);
    expect(load(rawFile(`${exactMiB}${" ".repeat(1_048_576 - exactMiB.length)}`)).records).toHaveLength(1);
    expect(load(file(Array.from({ length: 1_000 }, () => valid))).records).toHaveLength(1_000);
    expect(() => load(file(Array.from({ length: 1_001 }, () => valid)))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
    expect(() => load(rawFile(`${exactMiB}${" ".repeat(1_048_577 - exactMiB.length)}`))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid.");
  });
  it("accepts an expiry exactly thirty days after verification", () => {
    expect(load(file([{ ...valid, verifiedAt: "2026-08-19T12:00:00.000Z", expiresAt: "2026-09-18T12:00:00.000Z" }])).records).toHaveLength(1);
  });
  it("rejects OpenAI-compatible records that contain OpenRouter routing", () => expect(() => load(file([{ ...valid, providerType: "openai_compatible", providerRoutingSlugs: ["openai/gpt-4o"] }]))).toThrow("TEXT_SCHEMA_VERIFICATION_FILE is invalid."));
});
