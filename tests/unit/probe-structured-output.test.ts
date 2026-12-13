import { Ajv } from "ajv";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  decodeOpenAiWireOutput,
  getProviderOutputSchemaV2,
  openAiOutputSchemaVersions,
  originalProviderSchemaVersion,
  providerOutputSchemaOperationV2Schema
} from "../../packages/contracts/src/provider-output-schema.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { loadSchemaVerificationFile } from "../../services/runtime/src/provider-schema-verification.js";
import {
  DEFAULT_STRUCTURED_OUTPUT_PROBE,
  prepareStructuredOutputProbe,
  runStructuredOutputProbe,
  syntheticRequestInput,
  validateExecutionPriceObservation,
  validateResponse,
  type ProbeExecutor
} from "../../scripts/lib/structured-output-probe.js";
import { main as probeCli } from "../../scripts/probe-structured-output.js";
import { runAnthropicSmoke } from "../../scripts/lib/anthropic-smoke.js";
import { createProviderTransport } from "../../packages/story-engine/src/providers.js";

const options = {
  ...DEFAULT_STRUCTURED_OUTPUT_PROBE,
  route: "novita/fp8",
  priceObservedAt: "2026-09-18T18:52:22.331Z"
};

it("requires configured preset routing as explicit input instead of silently selecting a public route", async () => {
  const loadLiveRuntime = vi.fn();
  await expect(probeCli(["--price-observed-at", options.priceObservedAt], { loadLiveRuntime }))
    .rejects.toThrow(/route/);
  expect(loadLiveRuntime).not.toHaveBeenCalled();
});

it("prepares the complete v2 operation and stream catalog without loading live runtime or fetching", async () => {
  const loadLiveRuntime = vi.fn();
  const fetch = vi.fn();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  const plan = prepareStructuredOutputProbe(options);

  await probeCli(["--route", options.route, "--price-observed-at", options.priceObservedAt], { loadLiveRuntime });
  expect(loadLiveRuntime).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  globalThis.fetch = originalFetch;
  expect(plan.requests).toHaveLength(21);
  expect(plan.profileId).toBeNull();
  expect(plan.safePlan).toMatchObject({
    model: "deepseek/deepseek-v3.2-exp",
    route: "novita/fp8",
    configuredCandidateOrder: ["novita/fp8"],
    pricingScope: "hypothetical_explicit_candidate_set",
    targetPreset: "@preset/nexus-nsfw",
    requestCount: 21,
    maxInferenceCostUsd: 0.946607
  });
  expect(JSON.stringify(plan.safePlan)).not.toContain("Synthetic lantern");
  expect(JSON.stringify(plan.safePlan)).not.toContain("secret");
});

it("rejects invalid execution ceilings and non-canonical target metadata before dispatch", () => {
  for (const invalid of [
    { ...options, model: "@preset/nexus-nsfw" },
    { ...options, route: "novita" },
    { ...options, inputUsdPerToken: 0 },
    { ...options, priceObservedAt: "not-a-timestamp" },
    { ...options, contextTokens: 163_839 }
  ]) expect(() => prepareStructuredOutputProbe(invalid)).toThrow();

  expect(() => prepareStructuredOutputProbe({ ...options, maxCalls: 17 })).toThrow(/21/);
  expect(() => prepareStructuredOutputProbe({ ...options, maxOutputTokens: 2047 })).toThrow(/2048/);
});

it("serializes registered strict schemas for the exact selected full route and derives the conservative cost ceiling", () => {
  const plan = prepareStructuredOutputProbe(options);
  const largest = Math.max(...plan.requests.map((request) => request.bodyByteCount));

  expect(plan.safePlan.largestBodyByteCount).toBe(largest);
  expect(plan.safePlan.routeConfigHash).toMatch(/^[a-f0-9]{64}$/);
  expect(plan.safePlan.maxInferenceCostUsd).toBe(0.946607);
  for (const request of plan.requests) {
    const body = JSON.parse(request.body);
    expect(body.provider).toEqual({ require_parameters: true, only: ["novita/fp8"] });
    expect(body.response_format.json_schema.name).toBe(getProviderOutputSchemaV2(request.operation).name);
    expect(request.schemaHash).toBe(getProviderOutputSchemaV2(request.operation).schemaHash);
  }
  expect(JSON.parse(plan.requests[0]!.body).messages[1].content).toContain("tracker_updates");
});

it("keeps synthetic nested tracker values through production parsing and validates every wire schema", () => {
  const plan = prepareStructuredOutputProbe(options);
  const validator = new Ajv({ strict: false, allErrors: true });
  for (const request of plan.requests) {
    const wire = request.syntheticResponse;
    expect(validator.compile(getProviderOutputSchemaV2(request.operation).schema)(wire)).toBe(true);
    expect(request.validate(wire)).toEqual({ ok: true });
  }
  const stories = plan.requests.filter((request) => request.operation === "story");
  expect(stories).toHaveLength(2);
  expect(stories.every((request) => request.validate(request.syntheticResponse).ok)).toBe(true);
});

it("stops at the first failed synthetic response and fabricates no proposed record", async () => {
  const plan = prepareStructuredOutputProbe(options);
  const execute = vi.fn<ProbeExecutor>(async (request) => ({
    content: JSON.stringify(request.syntheticResponse),
    finishReason: "stop",
    returnedModel: request.model,
    returnedProviderRoute: request.route,
    preparedRequest: { body: request.body, payloadHash: request.payloadHash }
  }));
  execute.mockImplementationOnce(async () => ({
    content: "{",
    finishReason: "stop",
    returnedModel: "DeepSeek V3.2 Exp",
    returnedProviderRoute: "Novita",
    preparedRequest: { body: plan.requests[0]!.body, payloadHash: plan.requests[0]!.payloadHash }
  }));

  const result = await runStructuredOutputProbe(plan, execute);

  expect(execute).toHaveBeenCalledTimes(1);
  expect(result.proposedRecords).toEqual([]);
  expect(result.failure).toMatchObject({ call: 1, reason: "response_identity_or_completion" });
  expect(result.observations).toEqual([{ call: 1, operation: "story", streaming: true, status: "failed", returnedModel: "DeepSeek V3.2 Exp", returnedProviderRoute: "Novita" }]);
});

it.each([
  ["timeout", async () => { throw new Error("timeout"); }, "timeout"],
  ["refusal", async () => { throw new Error("refusal"); }, "refusal"],
  ["partial stream", async (request: any) => ({ content: JSON.stringify(request.syntheticResponse), finishReason: "length", returnedModel: request.model, returnedProviderRoute: request.route, preparedRequest: { body: request.body, payloadHash: request.payloadHash } }), "response_identity_or_completion"],
  ["malformed JSON", async (request: any) => ({ content: "{", finishReason: "stop", returnedModel: request.model, returnedProviderRoute: request.route, preparedRequest: { body: request.body, payloadHash: request.payloadHash } }), "invalid_json"],
  ["wire schema", async (request: any) => ({ content: JSON.stringify({ ...request.syntheticResponse, narration: "" }), finishReason: "stop", returnedModel: request.model, returnedProviderRoute: request.route, preparedRequest: { body: request.body, payloadHash: request.payloadHash } }), "wire_schema"],
  ["tracker data loss", async (request: any) => ({ content: JSON.stringify({ ...request.syntheticResponse, tracker_updates: [] }), finishReason: "stop", returnedModel: request.model, returnedProviderRoute: request.route, preparedRequest: { body: request.body, payloadHash: request.payloadHash } }), "story_parser"]
])("stops after the first %s without a proposed record", async (_label, execute, reason) => {
  const plan = prepareStructuredOutputProbe(options);
  const dispatch = vi.fn(execute as ProbeExecutor);
  const result = await runStructuredOutputProbe(plan, dispatch);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ proposedRecords: [], failure: { call: 1, reason } });
});

it("qualifies the complete v2 catalog and round-trips proposed records through the production loader and eligibility gate", async () => {
  const plan = prepareStructuredOutputProbe(options);
  const execute: ProbeExecutor = async (request) => ({
    content: JSON.stringify(request.syntheticResponse),
    finishReason: "stop",
    returnedModel: request.model,
    returnedProviderRoute: request.route,
    preparedRequest: { body: request.body, payloadHash: request.payloadHash }
  });

  const result = await runStructuredOutputProbe(plan, execute, { now: "2026-09-18T18:52:22.331Z" });

  expect(result.failure).toBeNull();
  expect(result.proposedRecords).toHaveLength(21);
  expect(result.proposedRecords.every((record) => record.version === 2 && record.adapterProtocol === "text-schema-adapter-v2")).toBe(true);
  expect(result.proposedRecords.every((record) => record.endpointIdentity === plan.endpointIdentity
    && record.routeConfigHash === plan.routeConfigHash
    && record.providerRoutingSlugs[0] === "novita/fp8")).toBe(true);
  expect(result.currentWorkerInvocationCoverage).toHaveLength(21);

  const directory = join(tmpdir(), `iq-probe-records-${Date.now()}-${Math.random()}`);
  const recordsPath = join(directory, "records.json");
  const { mkdir, writeFile, rm } = await import("node:fs/promises");
  await mkdir(directory);
  try {
    await writeFile(recordsPath, JSON.stringify(result.proposedRecords));
    const loaded = loadSchemaVerificationFile(recordsPath, { now: () => Date.parse("2026-09-18T18:52:22.331Z") });
    expect(loaded.records).toHaveLength(21);
    const capabilities = createProviderResponseFormatCapabilities({ records: loaded.records, registryDigest: loaded.digest, now: () => Date.parse("2026-09-18T18:52:22.331Z") });
    for (const record of result.proposedRecords) {
      const eligibility = capabilities.eligibilityV2({
        advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-18T18:52:22.331Z" },
        providerType: "openrouter", endpointIdentity: record.endpointIdentity, model: record.model,
        routeConfigHash: record.routeConfigHash, adapterProtocol: "text-schema-adapter-v2",
        operation: record.operation, schemaHash: record.schemaHash, streaming: record.streaming,
        now: "2026-09-18T18:52:22.331Z", nativeOpenTrackerObjects: record.nativeOpenTrackerObjects
      });
      expect(eligibility.status).toBe("verified");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects stale price evidence and refuses execution before runtime loading when no private report is reserved", async () => {
  expect(() => validateExecutionPriceObservation(options.priceObservedAt, "2026-09-19T18:52:22.332Z")).toThrow(/current/);
  const loadLiveRuntime = vi.fn();
  await expect(probeCli([
    "--execute", "--model", options.model, "--route", options.route,
    "--input-usd-per-token", String(options.inputUsdPerToken), "--output-usd-per-token", String(options.outputUsdPerToken),
    "--price-observed-at", options.priceObservedAt, "--context-tokens", String(options.contextTokens),
    "--max-calls", "21", "--max-output-tokens", "2048", "--max-input-tokens", "163840",
    "--max-cost-usd", "0.946607", "--accept-max-cost-usd", "0.946607",
    "--profile-id", "11111111-1111-4111-8111-111111111111", "--execution-authorization", "approved"
  ], { loadLiveRuntime, now: () => new Date(options.priceObservedAt) })).rejects.toThrow(/private --report/);
  expect(loadLiveRuntime).not.toHaveBeenCalled();
});

it("rejects unknown, duplicate, and missing execute guards before loading runtime", async () => {
  const loadLiveRuntime = vi.fn();
  for (const args of [
    ["--unknown"],
    ["--price-observed-at", options.priceObservedAt, "--price-observed-at", options.priceObservedAt],
    ["--execute", "--model", options.model]
  ]) await expect(probeCli(args, { loadLiveRuntime, now: () => new Date(options.priceObservedAt) })).rejects.toThrow();
  expect(loadLiveRuntime).not.toHaveBeenCalled();
});

it.each([
  ["--max-input-tokens", "163839"],
  ["--max-cost-usd", "0.766300"],
  ["--accept-max-cost-usd", "0.766300"]
])("rejects a fully specified below-ceiling %s before loading runtime", async (changedFlag, changedValue) => {
  const report = join(tmpdir(), `iq-probe-guard-${Date.now()}-${Math.random()}.json`);
  const loadLiveRuntime = vi.fn();
  const args = [
    "--execute", "--model", options.model, "--route", options.route,
    "--input-usd-per-token", String(options.inputUsdPerToken), "--output-usd-per-token", String(options.outputUsdPerToken),
    "--price-observed-at", options.priceObservedAt, "--context-tokens", "163840", "--max-calls", "21", "--max-output-tokens", "2048",
    "--max-input-tokens", "163840", "--max-cost-usd", "0.946607", "--accept-max-cost-usd", "0.946607",
    "--profile-id", "11111111-1111-4111-8111-111111111111", "--execution-authorization", "approved", "--report", report
  ];
  args[args.indexOf(changedFlag) + 1] = changedValue;
  await expect(probeCli(args, { loadLiveRuntime, now: () => new Date(options.priceObservedAt) }))
    .rejects.toThrow("Execution ceilings do not cover the prepared conservative bound exactly.");
  expect(loadLiveRuntime).not.toHaveBeenCalled();
});

it("keeps dry-run stdout free of synthetic prompt content", async () => {
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await probeCli(["--route", options.route, "--price-observed-at", options.priceObservedAt], { loadLiveRuntime: vi.fn() });
    expect(write.mock.calls.join("\n")).not.toContain("tracker_updates");
  } finally { write.mockRestore(); }
});

it("sets the standalone runtime role for documented execute arguments and attempts every cleanup", async () => {
  const report = join(tmpdir(), `iq-probe-${Date.now()}-${Math.random()}.json`);
  const previousRole = process.env.APP_ROLE;
  delete process.env.APP_ROLE;
  const poolEnd = vi.fn(async () => undefined);
  const transportClose = vi.fn(async () => { throw new Error("close"); });
  const loadLiveRuntime = vi.fn(async () => ({
    loadRuntimeConfig: () => ({ databaseUrl: "unused", credentialEncryptionKey: "unused", security: { providerNetworkAllowlist: [] } }),
    createDatabasePool: () => ({ end: poolEnd }),
    initialOwnerId: async () => { expect(process.env.APP_ROLE).toBe("all"); throw new Error("preflight"); },
    createProviderTransport: () => ({ close: transportClose }),
    createProviderNetworkPolicy: () => ({}),
    createWorkerProviderApplicationComposition: vi.fn()
  }));
  try {
    await expect(probeCli([
      "--execute", "--model", options.model, "--route", options.route, "--input-usd-per-token", String(options.inputUsdPerToken), "--output-usd-per-token", String(options.outputUsdPerToken), "--price-observed-at", options.priceObservedAt, "--context-tokens", "163840", "--max-calls", "21", "--max-output-tokens", "2048", "--max-input-tokens", "163840", "--max-cost-usd", "0.946607", "--accept-max-cost-usd", "0.946607", "--profile-id", "11111111-1111-4111-8111-111111111111", "--execution-authorization", "approved", "--report", report
    ], { loadLiveRuntime, now: () => new Date(options.priceObservedAt) })).rejects.toThrow(/Probe execution failed/);
    expect(poolEnd).toHaveBeenCalledTimes(1);
    expect(transportClose).toHaveBeenCalledTimes(1);
  } finally {
    if (previousRole === undefined) delete process.env.APP_ROLE; else process.env.APP_ROLE = previousRole;
    await unlink(report).catch(() => undefined);
  }
});

describe("Anthropic smoke test", () => {
  const smokeTransport = (fetcher: typeof fetch) => createProviderTransport({
    fetcher,
    policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } }
  });
  const message = (text: string) => ({ id: "msg_01", type: "message", role: "assistant", model: "claude-test-model",
    content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 5 } });
  const stream = (text: string) => new Response([
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...message(""), content: [], stop_reason: null } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
  ].join(""), { headers: { "content-type": "text/event-stream" } });
  const choices = { choices: ["Inspect the marker.", "Wait nearby.", "Follow the trail.", "Return to camp."], custom_action_suggestion: "Describe a careful next step." };
  const base = { baseUrl: "https://api.anthropic.com", model: "claude-test-model", apiKey: "test-key", profileStreaming: true,
    now: () => new Date("2026-12-13T00:00:00.000Z") };

  it("sends a plain turn in each delivery mode and one schema-bound request, and returns a record that the registry admits", async () => {
    const bodies: Record<string, any>[] = [];
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const text = body.output_config ? JSON.stringify(choices) : "The smoke test reached me.";
      return body.stream ? stream(text) : Response.json(message(text));
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runAnthropicSmoke({ ...base, operations: ["choices"], transport });
    await transport.close();

    expect(result.steps.map(step => [step.name, step.streaming, step.ok])).toEqual([
      ["turn", false, true], ["turn", true, true], ["choices-v2-anthropic-wire", false, true]
    ]);
    expect(result.steps[0]?.detail).toBe("stop reason end_turn, 12 input, 5 output tokens");
    expect(bodies.map(body => [Boolean(body.stream), body.output_config?.format?.type])).toEqual([[false, undefined], [true, undefined], [false, "json_schema"]]);
    const schema = getProviderOutputSchemaV2("choices", "choices-v2-anthropic-wire");
    expect(result.records).toEqual([expect.objectContaining({
      version: 2, providerType: "anthropic", model: "claude-test-model", operation: "choices", schemaHash: schema.schemaHash,
      streaming: false, verifiedAt: "2026-12-13T00:00:00.000Z", expiresAt: "2027-01-12T00:00:00.000Z", providerRoutingSlugs: []
    })]);

    const path = join(tmpdir(), `anthropic-smoke-${crypto.randomUUID()}.json`);
    await writeFile(path, JSON.stringify(result.records));
    try {
      const registry = loadSchemaVerificationFile(path, { now: () => Date.parse("2026-12-14T00:00:00.000Z") });
      const record = result.records[0]!;
      expect(createProviderResponseFormatCapabilities(registry).eligibilityV2({
        advertisement: null, providerType: "anthropic", endpointIdentity: record.endpointIdentity, model: record.model, routeConfigHash: record.routeConfigHash,
        adapterProtocol: "text-schema-adapter-v2", operation: "choices", schemaHash: schema.schemaHash, streaming: false, now: "2026-12-14T00:00:00.000Z"
      })).toMatchObject({ status: "verified" });
    } finally { await unlink(path); }
  });

  it("passes story in both delivery modes and an event trigger when the provider returns the wire form it was shown", async () => {
    // The fake provider returns the JSON the synthetic prompt shows, which is in the Anthropic wire form.
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const prompt = String(body.messages[0].content);
      const text = body.output_config ? prompt.slice(prompt.indexOf(": ") + 2) : "Reached.";
      return body.stream ? stream(text) : Response.json(message(text));
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runAnthropicSmoke({ ...base, operations: ["story", "event_trigger_before"], transport });
    await transport.close();

    expect(result.steps.slice(2).map(step => [step.name, step.streaming, step.ok, step.detail.split(",")[0]])).toEqual([
      ["story-native-v3-anthropic-wire", false, true, "stop reason end_turn"],
      ["story-native-v3-anthropic-wire", true, true, "stop reason end_turn"],
      ["event-trigger-before-v1-anthropic-wire", false, true, "stop reason end_turn"]
    ]);
    expect(result.records.map(record => [record.operation, record.streaming, record.nativeOpenTrackerObjects])).toEqual([
      ["story", false, true], ["story", true, true], ["event_trigger_before", false, false]
    ]);
    // The story request shows a tracker update as pairs with string values, the form the wire schema accepts.
    const storyPrompt = String(JSON.parse(String(fetcher.mock.calls[2]![1]!.body)).messages[0].content);
    expect(JSON.parse(storyPrompt.slice(storyPrompt.indexOf(": ") + 2)).tracker_updates).toEqual([
      [{ key: "name", value: "Synthetic trust" }, { key: "value", value: "watchful" }, { key: "status", value: "active" }]
    ]);
  });

  it("reports a failed step with what the provider said, and gives no record for it", async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.output_config) {
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: "output_config.format.schema: unsupported keyword" } }, { status: 400 });
      }
      return body.stream ? stream("Reached.") : Response.json(message("Reached."));
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const reported: string[] = [];
    const result = await runAnthropicSmoke({ ...base, operations: ["choices"], transport, report: step => reported.push(`${step.name}:${step.ok}`) });
    await transport.close();

    expect(reported).toEqual(["turn:true", "turn:true", "choices-v2-anthropic-wire:false"]);
    expect(result.steps[2]?.detail).toContain("HTTP 400");
    expect(result.steps[2]?.detail).toContain("provider_schema_unsupported");
    expect(result.records).toEqual([]);
  });

  it("fails a schema-bound step whose output breaks the checks Nexus applies", async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return body.stream ? stream("Reached.") : Response.json(message(body.output_config ? JSON.stringify({ ...choices, choices: ["Only one."] }) : "Reached."));
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runAnthropicSmoke({ ...base, operations: ["choices"], transport });
    await transport.close();
    expect(result.steps[2]).toMatchObject({ ok: false, detail: expect.stringContaining("breaks a limit of the original schema") });
    expect(result.records).toEqual([]);
  });
});

describe("synthetic responses for the version an OpenAI model is sent first", () => {
  it("shows a response that the sent schema accepts and that passes the checks Nexus applies once decoded", () => {
    for (const operation of providerOutputSchemaOperationV2Schema.options) {
      for (const schema of openAiOutputSchemaVersions(operation).slice(0, 1)) {
        const prompt = syntheticRequestInput(operation, schema.version);
        const shown = JSON.parse(prompt.slice(prompt.indexOf(": ") + 2));
        expect(new Ajv({ strict: false }).compile(schema.schema)(shown), schema.version).toBe(true);
        const decoded = decodeOpenAiWireOutput(operation, schema.version, shown);
        const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(schema.version)).schema;
        expect(validateResponse(operation, decoded, original, { stringTrackerValues: schema.version.endsWith("-openai-wire") }), schema.version).toEqual({ ok: true });
      }
    }
  });
});
