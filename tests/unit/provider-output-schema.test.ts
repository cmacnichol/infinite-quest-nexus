import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import {
  anthropicOutputSchemaVersions,
  anthropicSchemaIssues,
  decodeAnthropicWireOutput,
  decodeOpenAiWireOutput,
  isAnthropicWireSchemaVersion,
  isOpenAiWireSchemaVersion,
  openAiOutputSchemaVersions,
  openAiSchemaIssues,
  validOpenAiOutputLimits,
  originalProviderSchemaVersion,
  providerOutputSchemaOperationV2Schema,
  validAnthropicOutputLimits,
  findProviderOutputSchemaV2,
  findProviderOutputSchemaV2ByHash,
  getProviderOutputSchemaV2,
  lmStudioOutputSchemaVersions,
  providerOutputSchemaVersionsV2,
  selectProviderOutputSchemaV2,
  validLmStudioOutputLimits
} from "../../packages/contracts/src/provider-output-schema.js";
import { storyOutputEncodingContract, storyTurnOutputSchema, STORY_PARAGRAPH_WIRE_SCHEMA_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { continuityReviewSchema } from "../../packages/contracts/src/story-continuity-review.js";
import { sha256, stableStringify } from "../../packages/domain/src/text.js";
import { buildContinuityReviewInput, validateContinuityReview } from "../../packages/story-engine/src/continuity-review.js";
import { parseStoryOutput } from "../../packages/story-engine/src/output.js";
import { parseChoiceRepair } from "../../packages/story-engine/src/story-only-output.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { makeStructuredOutputStory, structuredOutputFactId, validChoiceRepair, validContinuityReview } from "../fixtures/generation-validation/structured-output-cases.js";

function validateWire(operation: "story" | "choices" | "continuity_review", value: unknown): boolean {
  const validate = new Ajv({ strict: false, allErrors: true }).compile(getProviderOutputSchema(operation).schema);
  return validate(value);
}

describe("provider output schema registry", () => {
  it("moves LM Studio's unsupported nonblank pattern into local validation and retains paragraph encoding", () => {
    const schema = lmStudioOutputSchemaVersions("story")[0]!;
    expect(schema.version).toBe("story-native-v3-lmstudio-grammar");
    expect(JSON.stringify(schema.schema)).not.toContain("\\\\S");
    expect(storyOutputEncodingContract(schema.version)).toBe(storyOutputEncodingContract(STORY_PARAGRAPH_WIRE_SCHEMA_VERSION));
    expect(validLmStudioOutputLimits("story", schema.version, { choices: ["Wait quietly."] })).toBe(true);
    expect(validLmStudioOutputLimits("story", schema.version, { choices: [" \t"] })).toBe(false);
  });

  it("sends LM Studio a continuity review schema without unique-items limits and checks them after decoding", () => {
    const schema = lmStudioOutputSchemaVersions("continuity_review")[0]!;
    expect(schema.version).toBe("continuity-review-v2-lmstudio-grammar");
    expect(JSON.stringify(getProviderOutputSchemaV2("continuity_review").schema)).toContain("uniqueItems");
    expect(JSON.stringify(schema.schema)).not.toContain("uniqueItems");
    // Nothing else changes: with the keyword put back, the form is the original schema.
    const original = getProviderOutputSchemaV2("continuity_review");
    expect(JSON.stringify(schema.schema).length).toBeLessThan(JSON.stringify(original.schema).length);
    expect(JSON.stringify(original.schema).replaceAll(/"uniqueItems":true,?/g, "").replaceAll(",}", "}")).toBe(JSON.stringify(schema.schema));

    const omission = (ids: string[]) => ({ ...validContinuityReview, verdict: "uncertain", findings: [{ kind: "omission", category: "thread_loss",
      severity: "warning", expectedEvidenceIds: ids, outputPath: "/narration", explanation: "A thread was dropped." }] });
    const review = omission(["a".repeat(64), "a".repeat(64)]);
    expect(validLmStudioOutputLimits("continuity_review", schema.version, omission(["a".repeat(64), "b".repeat(64)]))).toBe(true);
    expect(validLmStudioOutputLimits("continuity_review", schema.version, review)).toBe(false);
    // A version LM Studio is sent as it is has nothing left out, so nothing is checked here.
    expect(validLmStudioOutputLimits("continuity_review", original.version, review)).toBe(true);
  });

  it.each(["source_synthesis", "source_character"] as const)("retains the original %s schema and can select a verified grammar version", operation => {
    const [original, compatible] = providerOutputSchemaVersionsV2(operation);
    expect(getProviderOutputSchemaV2(operation)).toBe(original);
    expect(compatible?.schemaHash).not.toBe(original?.schemaHash);
    expect(selectProviderOutputSchemaV2(operation, schema => schema.schemaHash === compatible?.schemaHash)).toBe(compatible);
    expect(new Ajv({ strict: false }).compile(compatible!.schema)({ fields: [], characterFields: [], expansionCandidates: [] })).toBe(true);
  });

  it("accepts the complete native story wire object and preserves arbitrary tracker JSON", () => {
    const trackers = [{
      name: "Trust", value: "wary", metadata: { source: "conversation", history: [null, true, 2, { note: "guarded" }] }
    }];
    const story = makeStructuredOutputStory({ tracker_updates: trackers });

    expect(validateWire("story", story)).toBe(true);
    expect(storyTurnOutputSchema.parse(story).tracker_updates).toEqual(trackers);
    expect(parseStoryOutput(JSON.stringify(story))).toMatchObject({ ok: true, story: { tracker_updates: trackers } });
    expect(getProviderOutputSchema("story").requiresOpenTrackerObjects).toBe(true);
  });

  it.each([
    ["object-valued canonical facts", makeStructuredOutputStory({ canonical_facts: [{ content: "A fact." }] })],
    ["missing replacement fields", (() => { const story = makeStructuredOutputStory(); delete (story as Record<string, unknown>).scratchpad; return story; })()],
    ["wrong delta array", makeStructuredOutputStory({ canonical_fact_updates: "not an array" })],
    ["three choices", makeStructuredOutputStory({ choices: ["One.", "Two.", "Three."] })],
    ["five choices", makeStructuredOutputStory({ choices: ["One.", "Two.", "Three.", "Four.", "Five."] })],
    ["nonempty superseded facts", makeStructuredOutputStory({ superseded_facts: ["Old fact."] })],
    ["malformed supersession id", makeStructuredOutputStory({ canonical_fact_updates: [{ content: "A fact.", supersedes_fact_ids: ["not-a-uuid"] }] })],
    ["501 open threads", makeStructuredOutputStory({ open_threads: Array.from({ length: 501 }, () => "Resolve the observatory mystery.") })]
  ])("rejects %s at the provider wire boundary", (_name, story) => {
    expect(validateWire("story", story)).toBe(false);
  });

  it("accepts empty replacements and empty deltas at the provider wire boundary", () => {
    expect(validateWire("story", makeStructuredOutputStory({ scratchpad: "", continuity_summary: "", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] }))).toBe(true);
  });

  it.each([
    ["v4", "11111111-1111-4111-8111-111111111111", true],
    ["v7", "11111111-1111-7111-8111-111111111111", true],
    ["nil", "00000000-0000-0000-0000-000000000000", true],
    ["max", "ffffffff-ffff-ffff-ffff-ffffffffffff", true],
    ["invalid version", "11111111-1111-0111-8111-111111111111", false],
    ["invalid variant", "11111111-1111-4111-c111-111111111111", false]
  ])("matches the canonical fact UUID contract for %s", (_name, id, expected) => {
    const story = makeStructuredOutputStory({ canonical_fact_updates: [{ content: "The lantern changed.", supersedes_fact_ids: [id] }] });
    expect(storyTurnOutputSchema.safeParse(story).success).toBe(expected);
    expect(validateWire("story", story)).toBe(expected);
  });

  it("keeps operations separate from a complete story", () => {
    const story = makeStructuredOutputStory();
    expect(validateWire("choices", validChoiceRepair)).toBe(true);
    expect(() => parseChoiceRepair(JSON.stringify(validChoiceRepair))).not.toThrow();
    expect(validateWire("choices", story)).toBe(false);
    expect(validateWire("continuity_review", validContinuityReview)).toBe(true);
    expect(validateWire("continuity_review", story)).toBe(false);
  });

  it("leaves reference authority to semantic continuity review after JSON Schema accepts syntax", () => {
    const response = {
      version: "story-continuity-review-v1",
      verdict: "conflict",
      findings: [{
        kind: "contradiction", category: "location", severity: "contradiction",
        basis: { kind: "source", evidenceId: "a".repeat(64), quote: "Quay" },
        output: { path: "/narration", start: 0, end: 4, quote: "Mira" }, explanation: "The locations conflict."
      }]
    };
    expect(validateWire("continuity_review", response)).toBe(true);
    expect(validateContinuityReview({
      evidence: [{ id: "b".repeat(64), content: "Mira waits at the quay.", required: true, role: "source" }],
      requiredEvidenceIds: ["b".repeat(64)], direction: "Continue the scene.",
      draft: makeStructuredOutputStory(), draftHash: "c".repeat(64), projectionHash: "d".repeat(64), evidenceHash: "e".repeat(64), excluded: { scratchpad: 1, trackerFields: 0 }
    }, response)).toEqual({ version: "story-continuity-review-v1", verdict: "uncertain", findings: [] });
  });

  it("keeps source, candidate, and omission review unions syntactic while semantic review checks their references", () => {
    const draft = makeStructuredOutputStory();
    const input = buildContinuityReviewInput({
      evidence: [{ id: "a".repeat(64), content: "Quay", required: true, role: "source" }],
      requiredEvidenceIds: ["a".repeat(64)], direction: "Continue the scene.", draft
    });
    const source = { version: "story-continuity-review-v1", verdict: "conflict", findings: [{
      kind: "contradiction", category: "location", severity: "contradiction",
      basis: { kind: "source", evidenceId: "a".repeat(64), quote: "Quay" },
      output: { path: "/narration", start: 0, end: 4, quote: "Mira" }, explanation: "The locations conflict."
    }] };
    const candidate = { ...source, findings: [{ ...source.findings[0], basis: {
      kind: "candidate", draftHash: input.draftHash,
      location: { path: "/narration", start: 0, end: 4, quote: "Mira" }
    } }] };
    const omission = { version: "story-continuity-review-v1", verdict: "pass", findings: [{
      kind: "omission", category: "thread_loss", severity: "warning", expectedEvidenceIds: ["a".repeat(64)], outputPath: "/open_threads", explanation: "An unresolved thread was omitted."
    }] };
    for (const response of [source, candidate, omission]) {
      expect(validateWire("continuity_review", response)).toBe(true);
      expect(validateContinuityReview(input, response)).toEqual(response);
    }
  });

  it("preserves whitespace-bearing evidence quotations exactly as the continuity contract does", () => {
    const review = {
      version: "story-continuity-review-v1", verdict: "conflict", findings: [{
        kind: "contradiction", category: "location", severity: "contradiction",
        basis: { kind: "source", evidenceId: "a".repeat(64), quote: " Quay " },
        output: { path: "/narration", start: 0, end: 6, quote: " Mira " }, explanation: " Exact quotation. "
      }]
    };
    expect(validateWire("continuity_review", review)).toBe(true);
    expect(continuityReviewSchema.parse(review)).toEqual(review);
  });

  it("leaves continuity cross-field verdict and quote-offset constraints to the semantic contract", () => {
    const contradiction = {
      kind: "contradiction", category: "location", severity: "contradiction",
      basis: { kind: "source", evidenceId: "a".repeat(64), quote: "Quay" },
      output: { path: "/narration", start: 4, end: 4, quote: "Mira" }, explanation: "The locations conflict."
    };
    const malformedLocation = { version: "story-continuity-review-v1", verdict: "conflict", findings: [contradiction] };
    const passWithContradiction = { ...malformedLocation, verdict: "pass" };
    const conflictWithoutContradiction = { version: "story-continuity-review-v1", verdict: "conflict", findings: [] };

    for (const response of [malformedLocation, passWithContradiction, conflictWithoutContradiction]) {
      expect(validateWire("continuity_review", response)).toBe(true);
      expect(continuityReviewSchema.safeParse(response).success).toBe(false);
    }
  });

  it("counts the characters of a continuity quote like JSON Schema does, and its offsets in UTF-16 units", () => {
    const review = (astralQuote: string, end: number) => ({
      version: "story-continuity-review-v1", verdict: "conflict", findings: [{
        kind: "contradiction", category: "location", severity: "contradiction",
        basis: { kind: "source", evidenceId: "a".repeat(64), quote: "Quay" },
        output: { path: "/narration", start: 0, end, quote: astralQuote }, explanation: "The locations conflict."
      }]
    });
    for (const [length, accepted] of [[1000, true], [1001, false]] as const) {
      const quote = "😀".repeat(length);
      expect(validateWire("continuity_review", review(quote, quote.length))).toBe(accepted);
      expect(continuityReviewSchema.safeParse(review(quote, quote.length)).success).toBe(accepted);
    }
    expect(continuityReviewSchema.safeParse(review("😀".repeat(1000), 1000)).success).toBe(false);
  });

  it("uses immutable versioned schema content and a stable content hash", () => {
    const story = getProviderOutputSchema("story");
    expect(story.version).toBe("story-native-v1");
    expect(story.schemaHash).toBe(sha256(stableStringify(story.schema)));
    expect(Object.isFrozen(story)).toBe(true);
    expect(Object.isFrozen(story.schema)).toBe(true);
    expect(() => { (story.schema as Record<string, unknown>).type = "array"; }).toThrow(TypeError);
    expect(story.schemaHash).toBe(sha256(stableStringify(story.schema)));
    expect(getProviderOutputSchema("choices").version).toBe("choices-v1");
    expect(getProviderOutputSchema("continuity_review").version).toBe("continuity-review-v1");
    expect(structuredOutputFactId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("versioned v2 schema catalog", () => {
  it("returns the preferred version by default and every registered version by name", () => {
    const versions = providerOutputSchemaVersionsV2("story");
    expect(versions.length).toBeGreaterThanOrEqual(1);
    expect(getProviderOutputSchemaV2("story")).toBe(versions[0]);
    for (const entry of versions) expect(getProviderOutputSchemaV2("story", entry.version)).toBe(entry);
  });

  it("keeps story-native-v2 addressable with its original hash", () => {
    const legacy = findProviderOutputSchemaV2("story", "story-native-v2");
    expect(legacy?.name).toBe("infinite_quest_story_native_v2");
    // Pinned to the literal hash (verified unchanged pre/post branch), not just
    // a hex-shaped regex, so a schema-changing regression fails this test.
    expect(legacy?.schemaHash).toBe("10765575fa1c47721ba4f72f81d918edc2dbf6df288e952f84ae4f485bcc55d7");
  });

  it("asks for clothes after the person, and for the whole outfit after the garments, in the order of a frozen request", () => {
    type Node = { properties: Record<string, Node>; items: Node; anyOf: Node[] };
    const person = (getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v3").schema as unknown as Node).properties.characters!.items;
    const written = (node: Node) => Object.keys(node.properties).sort();
    expect(written(person)).toEqual(["aliases", "existingCharacterId", "identityEvidence", "localKey", "name", "observations", "outfit"]);
    expect(written(person.properties.outfit!.anyOf[0]!)).toEqual(["tookOff", "wears", "whole"]);
  });
  it("rejects an unknown version", () => {
    expect(findProviderOutputSchemaV2("story", "story-native-v999")).toBeUndefined();
    expect(() => getProviderOutputSchemaV2("story", "story-native-v999")).toThrow(/Unknown story schema version/);
  });

  it("resolves a registered version from its schema hash for persisted evidence that only carries a hash", () => {
    const preferred = getProviderOutputSchemaV2("story");
    expect(findProviderOutputSchemaV2ByHash("story", preferred.schemaHash)).toBe(preferred);
    expect(findProviderOutputSchemaV2ByHash("story", "f".repeat(64))).toBeUndefined();
  });
});

describe("story-native-v3 paragraph wire schema", () => {
  const v3 = getProviderOutputSchemaV2("story", STORY_PARAGRAPH_WIRE_SCHEMA_VERSION);
  const validate = new Ajv({ strict: false, allErrors: true }).compile(v3.schema);
  const base = makeStructuredOutputStory();
  const { narration: _narration, ...withoutNarration } = base;

  it("is preferred and requires narration_paragraphs instead of narration", () => {
    expect(getProviderOutputSchemaV2("story").version).toBe(STORY_PARAGRAPH_WIRE_SCHEMA_VERSION);
    expect(validate({ ...withoutNarration, narration_paragraphs: ["“Stay,” Mara says.", "You nod."] })).toBe(true);
    expect(validate(base)).toBe(false);
    expect(validate({ ...withoutNarration, narration_paragraphs: [] })).toBe(false);
  });

  it("carries no prose pattern on paragraph items", () => {
    const items = (v3.schema as any).properties.narration_paragraphs.items;
    expect(items.pattern).toBeUndefined();
    expect(items.minLength).toBe(1);
  });

  it("selects the first acceptable version", () => {
    expect(selectProviderOutputSchemaV2("story", () => true)?.version).toBe("story-native-v3");
    expect(selectProviderOutputSchemaV2("story", (schema) => schema.version === "story-native-v2")?.version).toBe("story-native-v2");
    expect(selectProviderOutputSchemaV2("story", () => false)).toBeNull();
  });
});

describe("Anthropic wire versions", () => {
  const versions = providerOutputSchemaOperationV2Schema.options.flatMap((operation) => anthropicOutputSchemaVersions(operation));

  it("registers one for every version of every operation, with nothing Anthropic rejects", () => {
    expect(versions.length).toBeGreaterThanOrEqual(providerOutputSchemaOperationV2Schema.options.length);
    for (const schema of versions) {
      expect(isAnthropicWireSchemaVersion(schema.version), schema.version).toBe(true);
      expect(anthropicSchemaIssues(schema.schema), schema.version).toEqual([]);
      expect(findProviderOutputSchemaV2(schema.operation, originalProviderSchemaVersion(schema.version)), schema.version).toBeDefined();
    }
  });

  it("reports what Anthropic rejects in the registered schemas", () => {
    expect(anthropicSchemaIssues(getProviderOutputSchemaV2("story").schema)).toEqual(expect.arrayContaining([
      "an object that is not closed at /tracker_updates/items", "minItems above 1 at /choices", "maxLength at /custom_action_suggestion"
    ]));
    expect(anthropicSchemaIssues(getProviderOutputSchemaV2("continuity_review").schema).some((issue) => issue.startsWith("oneOf at "))).toBe(true);
    expect(anthropicSchemaIssues({ type: "object", additionalProperties: false, properties: { a: { anyOf: [{ type: "string" }], type: "string" }, b: { not: {} } }, required: ["a", "b"] }))
      .toEqual(["anyOf beside type or properties at /a", "not at /b"]);
  });

  it("counts optional properties and choices of types against Anthropic's limits", () => {
    const properties = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`p${index}`, { anyOf: [{ type: "string" }, { type: "null" }] }]));
    expect(anthropicSchemaIssues({ type: "object", additionalProperties: false, properties, required: [] })).toEqual([
      "25 optional properties, above the limit of 24", "25 properties with a choice of types, above the limit of 16"
    ]);
  });

  it("keeps the shape of a schema and drops only the limits", () => {
    const wire = getProviderOutputSchemaV2("choices", "choices-v2-anthropic-wire").schema as any;
    const original = getProviderOutputSchemaV2("choices").schema as any;
    expect(Object.keys(wire.properties)).toEqual(Object.keys(original.properties));
    expect(wire.required).toEqual(original.required);
    expect(wire.additionalProperties).toBe(false);
    expect(original.properties.choices.minItems).toBe(4);
    expect(wire.properties.choices).toEqual({ type: "array", minItems: 1, items: { type: "string" } });
  });

  it("sends an open object as key and value pairs and turns the pairs back into the object", () => {
    const version = "story-native-v3-anthropic-wire";
    const wire = getProviderOutputSchemaV2("story", version);
    expect(wire.requiresOpenTrackerObjects).toBe(true);
    expect((wire.schema as any).properties.tracker_updates.items).toEqual({
      type: "array", description: "One object, written as a list of its key and value pairs.",
      items: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"], additionalProperties: false }
    });
    const sent = { narration_paragraphs: ["The door opens."], tracker_updates: [[{ key: "name", value: "Gold" }, { key: "value", value: "12" }], []] };
    expect(decodeAnthropicWireOutput("story", version, sent)).toEqual({
      narration_paragraphs: ["The door opens."], tracker_updates: [{ name: "Gold", value: "12" }, {}]
    });
    expect(decodeAnthropicWireOutput("event_trigger_before", "event-trigger-before-v1-anthropic-wire",
      { activated_trigger_ids: ["t1"], reasons: [{ key: "t1", value: "The bell rang." }] }))
      .toEqual({ activated_trigger_ids: ["t1"], reasons: { t1: "The bell rang." } });
  });

  it("leaves a value alone when it is not in the wire form or the version is not a wire version", () => {
    const value = { tracker_updates: [{ name: "Gold" }, "text"] };
    expect(decodeAnthropicWireOutput("story", "story-native-v3-anthropic-wire", value)).toEqual(value);
    const pairs = { tracker_updates: [[{ key: "name", value: "Gold" }]] };
    expect(decodeAnthropicWireOutput("story", "story-native-v3", pairs)).toBe(pairs);
  });

  it("checks the limits the wire version leaves out against the original schema", () => {
    const version = "choices-v2-anthropic-wire";
    const four = { choices: ["Go north.", "Go south.", "Wait.", "Speak."], custom_action_suggestion: "Open the door." };
    expect(validAnthropicOutputLimits("choices", version, four)).toBe(true);
    expect(validAnthropicOutputLimits("choices", version, { ...four, choices: four.choices.slice(0, 3) })).toBe(false);
    expect(validAnthropicOutputLimits("choices", version, { ...four, custom_action_suggestion: "x".repeat(2_001) })).toBe(false);
    expect(validAnthropicOutputLimits("choices", version, { ...four, choices: ["  ", ...four.choices.slice(1)] })).toBe(false);
    expect(validAnthropicOutputLimits("choices", "choices-v2", { choices: [] })).toBe(true);
    const story = { tracker_updates: Array.from({ length: 201 }, () => ({ name: "Gold" })) };
    expect(validAnthropicOutputLimits("story", "story-native-v3-anthropic-wire", story)).toBe(false);
    expect(validAnthropicOutputLimits("story", "story-native-v3-anthropic-wire", { tracker_updates: [{ name: "Gold", value: "12" }] })).toBe(true);
  });

  it("leaves the hash of every earlier version unchanged", () => {
    expect(getProviderOutputSchemaV2("story", "story-native-v3").schemaHash).not.toBe(getProviderOutputSchemaV2("story", "story-native-v3-anthropic-wire").schemaHash);
    expect(providerOutputSchemaVersionsV2("story").map((schema) => schema.version)).toEqual([
      "story-native-v3", "story-native-v2", "story-native-v3-lmstudio-grammar", "story-native-v2-lmstudio-grammar",
      "story-native-v3-anthropic-wire", "story-native-v2-anthropic-wire",
      "story-native-v3-openai-wire-v2", "story-native-v2-openai-wire-v2",
      "story-native-v3-openai-wire", "story-native-v2-openai-wire"
    ]);
  });
});

describe("OpenAI wire versions", () => {
  const WIRE_OPERATIONS = ["cast_discovery", "story", "continuity_review", "event_trigger_before", "event_trigger_after"];

  it("retains frozen originals while typing cast versions and nested continuity kinds", () => {
    for (const [i, wire] of openAiOutputSchemaVersions("cast_discovery").entries()) {
      const original = getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v" + (i + 1));
      expect(openAiSchemaIssues(original.schema)).toContain("missing type for const at /version");
      expect(wire.schemaHash).not.toBe(original.schemaHash);
      expect((wire.schema as any).properties.version).toEqual({ type: "integer", const: i + 1 });
      expect(originalProviderSchemaVersion(wire.version)).toBe(original.version);
    }
    const prior = getProviderOutputSchemaV2("continuity_review", "continuity-review-v2-openai-wire");
    expect(openAiSchemaIssues(prior.schema)).toContain("missing type for const at /findings/items/anyOf[0]/basis/anyOf[0]/kind");
    const wire = openAiOutputSchemaVersions("continuity_review")[0]!;
    expect(wire.schemaHash).not.toBe(prior.schemaHash);
    const alternatives = (wire.schema as any).properties.findings.items.anyOf[0].properties.basis.anyOf;
    expect(alternatives.map((item: any) => item.properties.kind)).toEqual([
      { type: "string", const: "source" }, { type: "string", const: "candidate" }
    ]);
    expect(openAiOutputSchemaVersions("source_extraction")[0]).toBe(getProviderOutputSchemaV2("source_extraction"));
  });

  it("reports fine-tune restrictions on nested fields without removing any constraints", () => {
    for (const property of [
      { type: "string", minLength: 1, maxLength: 2, pattern: "^a", format: "uuid" },
      { type: "number", minimum: 0, maximum: 10, multipleOf: 2 },
      { type: "array", minItems: 1, maxItems: 2, items: { type: "string" } }
    ]) {
      const schema = { type: "object", properties: { field: property }, required: ["field"], additionalProperties: false };
      expect(openAiSchemaIssues(schema, { model: "gpt-4.1-mini" })).toEqual([]);
      const issues = openAiSchemaIssues(schema, { model: "ft:gpt-4.1-mini:example:writer" });
      for (const keyword of Object.keys(property).filter(key => key !== "type" && key !== "items")) {
        expect(issues).toContain(`fine-tuned models do not support ${keyword} at /field`);
      }
    }
  });

  it("counts property, definition, enum and constant characters and validates formats", () => {
    const check = (property: unknown) => openAiSchemaIssues({ type: "object", properties: { a: property },
      required: ["a"], additionalProperties: false, $defs: { b: { type: "string", const: "x" } } });
    for (const size of [119999, 120000, 120001]) {
      expect(check({ enum: ["y".repeat(size - 3)] }).join()).toBe(size > 120000
        ? "120001 string characters, above the limit of 120000" : "");
    }
    for (const count of [250, 251]) for (const size of [14999, 15000, 15001]) {
      const values = Array.from({ length: count - 1 }, (_, i) => String(i));
      values.push("z".repeat(size - values.join("").length));
      expect(check({ type: "string", enum: values }).join()).toBe(count > 250 && size > 15000
        ? "15001 enum characters at /a, above the limit of 15000" : "");
    }
    for (const format of ["date", "time", "date-time", "duration", "email", "hostname", "ipv4", "ipv6", "uuid"]) {
      expect(check({ type: "string", format })).toEqual([]);
    }
    expect(check({ type: "string", format: "uri" })).toContain("unsupported format at /a");
  });

  it("sends every operation a schema that OpenAI's strict structured output accepts", () => {
    for (const operation of providerOutputSchemaOperationV2Schema.options) {
      const versions = openAiOutputSchemaVersions(operation);
      expect(versions.length, operation).toBeGreaterThan(0);
      for (const schema of versions) {
        expect(openAiSchemaIssues(schema.schema), schema.version).toEqual([]);
        expect(schema.name, schema.version).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      }
    }
  });

  it("adds a wire version only where a registered version breaks a stated rule, and keeps every other version as it is", () => {
    for (const operation of providerOutputSchemaOperationV2Schema.options) {
      const wire = WIRE_OPERATIONS.includes(operation);
      for (const schema of openAiOutputSchemaVersions(operation)) {
        expect(isOpenAiWireSchemaVersion(schema.version), schema.version).toBe(wire);
        if (!wire) expect(findProviderOutputSchemaV2(operation, schema.version)).toBe(schema);
      }
    }
    expect(openAiOutputSchemaVersions("choices")[0]).toBe(getProviderOutputSchemaV2("choices", "choices-v2"));
    expect(originalProviderSchemaVersion("story-native-v3-openai-wire")).toBe("story-native-v3");
  });

  it("reserves string-only tracker versions for frozen contracts and round trips recursive JSON in both Story encodings", () => {
    for (const wire of openAiOutputSchemaVersions("story")) {
      const original = originalProviderSchemaVersion(wire.version);
      const prior = getProviderOutputSchemaV2("story", original + "-openai-wire");
      expect(selectProviderOutputSchemaV2("story", candidate => candidate.schemaHash === prior.schemaHash)).toBeNull();
      expect(findProviderOutputSchemaV2ByHash("story", prior.schemaHash)).toBe(prior);
      expect(wire.schemaHash).not.toBe(prior.schemaHash);
      expect(storyOutputEncodingContract(prior.version)).toBe(storyOutputEncodingContract(original));
      const values = [null, true, false, 0, -2, 2.25, "2", [], { pairs: [] }, { pairs: [{ key: "pairs", value: [1] }] }];
      const decoded = decodeOpenAiWireOutput("story", wire.version, { tracker_updates: [[{ key: "value", value: values }]] });
      expect(decoded).toEqual({ tracker_updates: [{ value: [null, true, false, 0, -2, 2.25, "2", [], {}, { pairs: [1] }] }] });
    }
  });

  it("rejects malformed or repeated pairs, including duplicates inside arrays", () => {
    const version = openAiOutputSchemaVersions("story")[0]!.version;
    const duplicate = [{ key: "a", value: "first" }, { key: "a", value: "last" }];
    for (const update of [duplicate, { a: "unwrapped" }, [{ key: "a" }], [{ key: 1, value: true }],
      [{ key: "a", value: [1, { pairs: duplicate }] }], [{ key: "a", value: { pairs: [], extra: 0 } }],
      [{ key: "a", value: false, extra: true }], [{ key: "a", value: Infinity }]]) {
      expect(() => decodeOpenAiWireOutput("story", version, { tracker_updates: [update] })).toThrow();
    }
    expect(() => decodeOpenAiWireOutput("story", "story-native-v3-openai-wire", { tracker_updates: [duplicate] })).toThrow(/Repeated/);
    expect(() => decodeOpenAiWireOutput("event_trigger_after", "event-trigger-after-v1-openai-wire", { reasons: duplicate })).toThrow(/Repeated/);
  });

  it("names the rules a registered version breaks", () => {
    expect(openAiSchemaIssues(getProviderOutputSchemaV2("story", "story-native-v3").schema)).toEqual(["an object that is not closed at /tracker_updates/items"]);
    expect(openAiSchemaIssues(getProviderOutputSchemaV2("continuity_review").schema)).toEqual(expect.arrayContaining([
      "oneOf at /findings/items", "uniqueItems at /findings/items/oneOf[1]/expectedEvidenceIds"]));
    expect(openAiSchemaIssues({ type: "object", properties: { a: { type: "string" } }, required: [], additionalProperties: false }))
      .toEqual(["a property that is not required at the root"]);
    expect(openAiSchemaIssues({ anyOf: [{ type: "object", properties: {}, required: [], additionalProperties: false }] })).toContain("a root that is not an object");
    expect(openAiSchemaIssues({ type: "object", properties: { a: { allOf: [] } }, required: ["a"], additionalProperties: false })).toEqual(["allOf at /a"]);
  });

  it("keeps the limits OpenAI enforces, and sends an open object as key and value pairs", () => {
    const wire = getProviderOutputSchemaV2("story", "story-native-v3-openai-wire");
    expect(wire.requiresOpenTrackerObjects).toBe(true);
    const properties = (wire.schema as any).properties;
    expect(properties.choices).toEqual({ type: "array", minItems: 4, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 2_000, pattern: expect.any(String) } });
    expect(properties.tracker_updates).toMatchObject({ type: "array", maxItems: 200, items: { type: "array",
      items: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"], additionalProperties: false } } });
    const review = getProviderOutputSchemaV2("continuity_review", "continuity-review-v2-openai-wire").schema as any;
    expect(review.properties.findings.items).toHaveProperty("anyOf");
    expect(JSON.stringify(review)).not.toContain("uniqueItems");
  });

  it("turns the pairs back into objects and checks unique items against the original schema", () => {
    const sent = { narration_paragraphs: ["The door opens."], tracker_updates: [[{ key: "name", value: "Gold" }]] };
    expect(decodeOpenAiWireOutput("story", "story-native-v3-openai-wire", sent)).toEqual({ narration_paragraphs: ["The door opens."], tracker_updates: [{ name: "Gold" }] });
    expect(decodeOpenAiWireOutput("story", "story-native-v3", sent)).toBe(sent);
    expect(decodeOpenAiWireOutput("event_trigger_after", "event-trigger-after-v1-openai-wire", { activated_trigger_ids: [], reasons: [{ key: "t1", value: "Rang." }] }))
      .toEqual({ activated_trigger_ids: [], reasons: { t1: "Rang." } });
    const hash = "a".repeat(64);
    const omission = (ids: string[]) => ({ version: "story-continuity-review-v1", verdict: "uncertain", findings: [{ kind: "omission", category: "thread_loss",
      severity: "warning", expectedEvidenceIds: ids, outputPath: "/narration", explanation: "Missing." }] });
    expect(validOpenAiOutputLimits("continuity_review", "continuity-review-v2-openai-wire", omission([hash]))).toBe(true);
    expect(validOpenAiOutputLimits("continuity_review", "continuity-review-v2-openai-wire", omission([hash, hash]))).toBe(false);
    expect(validOpenAiOutputLimits("continuity_review", "continuity-review-v2", omission([hash, hash]))).toBe(true);
  });
});
