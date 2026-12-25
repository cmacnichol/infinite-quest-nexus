import { runOpenRouterSmoke } from "../../scripts/lib/openrouter-smoke.js";
import { Ajv } from "ajv";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  decodeOpenAiWireOutput,
  getProviderOutputSchemaV2,
  isOpenAiWireSchemaVersion,
  lmStudioOutputSchemaVersions,
  openAiOutputSchemaVersions,
  originalProviderSchemaVersion,
  providerOutputSchemaOperationV2Schema,
  type ProviderOutputSchemaOperationV2
} from "../../packages/contracts/src/provider-output-schema.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { loadSchemaVerificationFile } from "../../services/runtime/src/provider-schema-verification.js";
import {
  DEFAULT_STRUCTURED_OUTPUT_PROBE,
  prepareStructuredOutputProbe,
  providerRequestForPreparedProbe,
  runStructuredOutputProbe,
  syntheticRequestInput,
  validateExecutionPriceObservation,
  validateResponse,
  type ProbeExecutor
} from "../../scripts/lib/structured-output-probe.js";
import { main as probeCli } from "../../scripts/probe-structured-output.js";
import { runAnthropicSmoke } from "../../scripts/lib/anthropic-smoke.js";
import { manifestUpstreamHash } from "../../packages/contracts/src/text-response-format.js";
import { runManifestSmoke } from "../../scripts/lib/manifest-smoke.js";
import { runOpenAiSmoke } from "../../scripts/lib/openai-smoke.js";
import { capabilityRouteConfigHash } from "../../packages/contracts/src/provider-capability-identity.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { openAiSmokePolicy } from "../../scripts/lib/structured-output-probe.js";
import { endpointChatSettings, endpointSchemaPolicy, endpointServer, probeEndpointSchemas, runEndpointSmoke } from "../../scripts/lib/endpoint-smoke.js";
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

it.each([["strict", 1], ["sentence_v2", 2], ["outfit_v3", 3]] as const)("pins the OpenRouter %s cast schema within the authorized batch", async (castPolicy, version) => {
  const plan = prepareStructuredOutputProbe({ ...options, castPolicy });
  const request = plan.requests.find(item => item.operation === "cast_discovery")!;
  const schema = getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v" + version);
  expect(plan.requests).toHaveLength(options.maxCalls);
  expect(request.schemaHash).toBe(schema.schemaHash);
  expect(request.syntheticResponse).toMatchObject({ version });
  expect(providerRequestForPreparedProbe(request, plan.routeConfigHash).responseContract.schemaHash).toBe(schema.schemaHash);
  const result = await runStructuredOutputProbe(plan, async row => ({
    content: JSON.stringify(row.syntheticResponse), finishReason: "stop", returnedModel: row.model,
    returnedProviderRoute: row.route, preparedRequest: { body: row.body, payloadHash: row.payloadHash }
  }));
  expect(result.proposedRecords.find(row => row.operation === "cast_discovery")).toMatchObject({ schemaHash: schema.schemaHash, castEvidence: true });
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

  it("passes story in both delivery modes, an event trigger and both picture prompt formats when the provider returns the wire form it was shown", async () => {
    // The fake provider returns the JSON the synthetic prompt shows, which is in the Anthropic wire form.
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const prompt = String(body.messages[0].content);
      const text = body.output_config ? prompt.slice(prompt.indexOf(": ") + 2) : "Reached.";
      return body.stream ? stream(text) : Response.json(message(text));
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runAnthropicSmoke({ ...base, operations: ["story", "event_trigger_before", "illustration_prompt_refinement"], transport });
    await transport.close();

    expect(result.steps.slice(2).map(step => [step.name, step.streaming, step.ok, step.detail.split(",")[0]])).toEqual([
      ["story-native-v3-anthropic-wire", false, true, "stop reason end_turn"],
      ["story-native-v3-anthropic-wire", true, true, "stop reason end_turn"],
      ["event-trigger-before-v1-anthropic-wire", false, true, "stop reason end_turn"],
      ["illustration-prompt-refinement-v1-anthropic-wire", false, true, "stop reason end_turn"],
      ["illustration-prompt-refinement-v2-anthropic-wire", false, true, "stop reason end_turn"],
      ["illustration-prompt-refinement-v3-anthropic-wire", false, true, "stop reason end_turn"]
    ]);
    expect(result.records.map(record => [record.operation, record.streaming, record.nativeOpenTrackerObjects])).toEqual([
      ["story", false, true], ["story", true, true], ["event_trigger_before", false, false],
      ["illustration_prompt_refinement", false, false], ["illustration_prompt_refinement", false, false], ["illustration_prompt_refinement", false, false]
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

describe("OpenAI smoke test", () => {
  const smokeTransport = (fetcher: typeof fetch) => createProviderTransport({
    fetcher,
    policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } }
  });
  const usage = (cached: number) => ({ input_tokens: cached + 12, input_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 },
    output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: cached + 17 });
  const response = (text: string, cached = 0) => ({ id: "resp_1", object: "response", model: "gpt-test-model", status: "completed",
    store: false, error: null, incomplete_details: null, usage: usage(cached),
    output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }] });
  const event = (type: string, body: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
  const stream = (text: string) => new Response([
    event("response.created", { response: { ...response(""), status: "in_progress", output: [], usage: null } }),
    event("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: text }),
    event("response.completed", { response: response(text) })
  ].join(""), { headers: { "content-type": "text/event-stream" } });
  const choices = { choices: ["Inspect the marker.", "Wait nearby.", "Follow the trail.", "Return to camp."], custom_action_suggestion: "Describe a careful next step." };
  const base = { baseUrl: "https://api.openai.com/v1", model: "gpt-test-model", apiKey: "test-key", profileStreaming: true,
    promptCacheKey: "a".repeat(64), now: () => new Date("2026-12-13T00:00:00.000Z") };
  /** Answers like an account that caches: a keyed request reads the cache from its second arrival on. */
  const account = (schemaText: (body: Record<string, any>) => string, cachedOnRepeat = 1_024) => {
    const bodies: Record<string, any>[] = [];
    let keyed = 0;
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const text = body.text ? schemaText(body) : "The smoke test reached me.";
      if (body.prompt_cache_key) return Response.json(response(text, keyed++ ? cachedOnRepeat : 0));
      return body.stream ? stream(text) : Response.json(response(text));
    });
    return { bodies, fetcher };
  };

  it("uses one Responses gateway for equivalent base URLs and rejects unsafe URLs without dispatch", async () => {
    const { fetcher } = account(() => JSON.stringify(choices));
    const transport = smokeTransport(fetcher as typeof fetch);
    try {
      const probe = (baseUrl: string) => runOpenAiSmoke({ ...base, baseUrl, operations: ["choices"], transport });
      await expect(probe("https://user:private@gateway.test/prefix#private")).rejects.toThrow("without credentials");
      expect(fetcher).not.toHaveBeenCalled();
      const direct = await probe("https://gateway.test/prefix");
      const versioned = await probe("https://gateway.test/prefix/v1/");
      expect(direct.records).toHaveLength(1);
      expect(direct.records).toEqual(versioned.records);
      expect(fetcher.mock.calls.every(([url]) => String(url) === "https://gateway.test/prefix/v1/responses")).toBe(true);
    } finally { await transport.close(); }
  });

  it("sends a plain turn in each delivery mode, two turns sharing a stable prefix and one schema-bound request, and returns a record that the registry admits", async () => {
    const { bodies, fetcher } = account(() => JSON.stringify(choices));
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runOpenAiSmoke({ ...base, operations: ["choices"], transport });
    await transport.close();

    const schema = getProviderOutputSchemaV2("choices");
    expect(result.steps.map(step => [step.name, step.streaming, step.status])).toEqual([
      ["turn", false, "passed"], ["turn", true, "passed"], ["cache write", false, "passed"], ["cache read", false, "passed"],
      [schema.version, false, "passed"]
    ]);
    expect(result.steps[0]?.detail).toContain("stop reason completed, 12 input, 0 cached, 5 output tokens");
    expect(result.steps[3]?.detail).toContain("cache read 1024, cache write 0");
    expect(result.steps[2]?.detail).toContain("cache read 0, cache write 0");
    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).toBe("https://api.openai.com/v1/responses");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer " + base.apiKey);
      expect(headers.has("OpenAI-Organization")).toBe(false);
      expect(headers.has("OpenAI-Project")).toBe(false);
    }
    expect(JSON.stringify(result)).not.toContain(base.apiKey);
    expect(bodies.map(body => [Boolean(body.stream), body.prompt_cache_key, body.text?.format?.type])).toEqual([
      [false, undefined, undefined], [true, undefined, undefined],
      [false, "a".repeat(64), undefined], [false, "a".repeat(64), undefined], [false, undefined, "json_schema"]
    ]);
    for (const body of bodies) {
      expect(body).not.toHaveProperty("instructions");
      expect(body.input[0].role).toBe("developer");
    }
    expect(bodies[3]!.input.slice(0, 2)).toEqual(bodies[2]!.input.slice(0, 2));
    expect(bodies[3]!.input[2].content).not.toBe(bodies[2]!.input[2].content);
    expect(bodies[2]!.input[1].content.length).toBeGreaterThan(16_000);
    expect(bodies[4]!.text.format).toMatchObject({ strict: true, name: schema.name });
    expect(result.records).toEqual([expect.objectContaining({
      version: 2, providerType: "openai", model: "gpt-test-model", operation: "choices", schemaHash: schema.schemaHash,
      streaming: false, verifiedAt: "2026-12-13T00:00:00.000Z", expiresAt: "2027-01-12T00:00:00.000Z", providerRoutingSlugs: []
    })]);

    const path = join(tmpdir(), `openai-smoke-${crypto.randomUUID()}.json`);
    await writeFile(path, JSON.stringify(result.records));
    try {
      const registry = loadSchemaVerificationFile(path, { now: () => Date.parse("2026-12-14T00:00:00.000Z") });
      const record = result.records[0]!;
      expect(createProviderResponseFormatCapabilities(registry).eligibilityV2({
        advertisement: null, providerType: "openai", endpointIdentity: record.endpointIdentity, model: record.model, routeConfigHash: record.routeConfigHash,
        adapterProtocol: "text-schema-adapter-v2", operation: "choices", schemaHash: schema.schemaHash, streaming: false, now: "2026-12-14T00:00:00.000Z"
      })).toMatchObject({ status: "verified" });
    } finally { await unlink(path); }
  });

  it("passes every operation when the provider returns the form it was shown, with the wire version where OpenAI needs one", async () => {
    const { fetcher } = account(body => { const prompt = String(body.input.at(-1).content); return prompt.slice(prompt.indexOf(": ") + 2); });
    const transport = smokeTransport(fetcher as typeof fetch);
    const operations = providerOutputSchemaOperationV2Schema.options;
    const result = await runOpenAiSmoke({ ...base, operations, transport });
    await transport.close();

    const schemaSteps = result.steps.slice(4);
    expect(schemaSteps.filter(step => step.status !== "passed")).toEqual([]);
    expect(schemaSteps.map(step => [step.name, step.streaming])).toEqual(operations.flatMap(operation => {
      if (operation === "cast_discovery" || operation === "illustration_prompt_refinement") return openAiOutputSchemaVersions(operation).map(schema => [schema.version, false]);
      const version = openAiOutputSchemaVersions(operation)[0]!.version;
      return operation === "story" ? [[version, false], [version, true]] : [[version, false]];
    }));
    expect(schemaSteps.map(step => step.name).filter(name => isOpenAiWireSchemaVersion(name)).length).toBeGreaterThanOrEqual(5);
    expect(result.records).toHaveLength(schemaSteps.length);
  });

  it.each(["name", "quote", "paragraphId", "status", "empty"])("blocks incorrect native cast %s while keeping valid V1 evidence", async field => {
    const { fetcher } = account(body => {
      const prompt = String(body.input.at(-1).content);
      const value = JSON.parse(prompt.slice(prompt.indexOf(": ") + 2));
      if (value.version !== 1) {
        const person = value.characters[0];
        if (field === "empty") person.observations = [];
        if (field === "status") person.observations[0].value = "dead";
        if (field === "paragraphId") person.observations[0].paragraphId = "p2";
        if (field === "quote") person.observations[0].quote = "Mira is missing";
        if (field === "name") person.name = "Other";
      }
      return JSON.stringify(value);
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    try {
      const result = await runOpenAiSmoke({ ...base, operations: ["cast_discovery"], schemaPolicy: "legacy", transport });
      expect(result.records[0]?.routeConfigHash).toBe(capabilityRouteConfigHash({ streaming: true, textResponseFormatPolicy: "legacy" }));
      expect(result.steps.slice(4).map(step => step.status)).toEqual(["passed", "failed", "failed"]);
      expect(result.records).toMatchObject([{ castEvidence: true, schemaHash: openAiOutputSchemaVersions("cast_discovery")[0]!.schemaHash }]);
    } finally { await transport.close(); }
  });

  it("binds the chosen reasoning effort and rejects unsupported smoke settings before dispatch", async () => {
    const bodies: Record<string, any>[] = [];
    const transport = smokeTransport((async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json({ ...response(body.text ? JSON.stringify(choices) : "Done"), model: "o3" });
    }) as typeof fetch);
    try {
      const probe = { ...base, operations: ["choices" as const], reasoningEffort: "medium" as const, transport };
      await expect(runOpenAiSmoke(probe)).rejects.toThrow(/reasoning effort/i);
      expect(bodies).toHaveLength(0);
      const result = await runOpenAiSmoke({ ...probe, model: "o3" });
      expect(result.records[0]?.routeConfigHash).toBe(capabilityRouteConfigHash({ streaming: true, reasoningEffort: "medium" }));
      expect(bodies.every(body => body.reasoning?.effort === "medium")).toBe(true);
      expect(result.steps[0]?.detail).toContain("output cap 8192, timeout 180s");
    } finally { await transport.close(); }
  });

  it("distinguishes unreported cache usage from genuine zero", async () => {
    const transport = smokeTransport((async () => Response.json({ ...response("Done"), usage: { input_tokens: 2000, output_tokens: 4 } })) as typeof fetch);
    try {
      const result = await runOpenAiSmoke({ ...base, operations: [], transport });
      expect(result.steps[2]?.detail).toContain("cache read unreported, cache write unreported");
      expect(result.steps[3]?.status).toBe("failed");
    } finally { await transport.close(); }
  });

  it("fails the repeated turn when OpenAI reports no cached tokens", async () => {
    const { fetcher } = account(() => JSON.stringify(choices), 0);
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runOpenAiSmoke({ ...base, operations: [], transport });
    await transport.close();
    expect(result.steps.map(step => [step.name, step.status])).toEqual([["turn", "passed"], ["turn", "passed"], ["cache write", "passed"], ["cache read", "failed"]]);
    expect(result.steps[3]?.detail).toContain("no cached tokens reported");
  });

  it("sends nothing more when the first plain turn fails, and reports the rest as not run", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: { message: "Incorrect API key provided: test-key.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }, { status: 401 }));
    const transport = smokeTransport(fetcher as typeof fetch);
    const reported: string[] = [];
    const result = await runOpenAiSmoke({ ...base, operations: ["choices"], transport, report: step => reported.push(`${step.name}:${step.status}`) });
    await transport.close();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(reported).toEqual(["turn:failed", "turn:not_run", "cache write:not_run", "cache read:not_run", `${getProviderOutputSchemaV2("choices").version}:not_run`]);
    expect(result.steps[0]?.detail).toContain("HTTP 401");
    expect(result.steps[0]?.detail).not.toContain("Incorrect API key provided");
    expect(JSON.stringify(result)).not.toContain("test-key");
    expect(result.records).toEqual([]);
  });

  it("sends nothing more when the first plain turn is answered by another model", async () => {
    const fetcher = vi.fn(async () => Response.json({ ...response("Reached."), model: "other-model" }));
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runOpenAiSmoke({ ...base, operations: ["choices"], transport });
    await transport.close();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.steps.map(step => step.status)).toEqual(["failed", "not_run", "not_run", "not_run", "not_run"]);
    expect(result.steps[0]?.detail).toContain("returned model other-model");
  });

  it("reports a rejected schema with what the provider said, and fails output that breaks the checks Nexus applies", async () => {
    const rejecting = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.text) return Response.json({ error: { message: "Invalid schema for response_format.", type: "invalid_request_error", param: "text.format.schema", code: "invalid_json_schema" } }, { status: 400 });
      return body.stream ? stream("Reached.") : Response.json(response("Reached.", 64));
    });
    let transport = smokeTransport(rejecting as typeof fetch);
    const rejected = await runOpenAiSmoke({ ...base, operations: ["choices"], transport });
    await transport.close();
    expect(rejected.steps[4]).toMatchObject({ status: "failed", detail: expect.stringContaining("HTTP 400") });
    expect(rejected.steps[4]?.detail).toContain("provider_schema_unsupported");
    expect(rejected.steps[4]?.detail).toContain("invalid_json_schema");
    expect(rejected.records).toEqual([]);

    const { fetcher } = account(() => JSON.stringify({ ...choices, choices: ["Only one."] }));
    transport = smokeTransport(fetcher as typeof fetch);
    const broken = await runOpenAiSmoke({ ...base, operations: ["choices"], transport });
    await transport.close();
    expect(broken.steps[4]?.status).toBe("failed");
    expect(broken.records).toEqual([]);
  });
});

describe("endpoint smoke test", () => {
  it("defaults to Modern and accepts only validated profile settings without echoing malformed values", () => {
    expect(endpointChatSettings(undefined)).toEqual({ preset: "modern" });
    const settings = { preset: "legacy", tokenLimitField: "max_completion_tokens", instructionRole: "developer",
      sampling: false, streamUsageOption: true, jsonObject: false };
    expect(endpointChatSettings(JSON.stringify(settings))).toEqual(settings);
    for (const value of ["canary", '{"preset":"legacy","apiKey":"canary"}', '{"preset":"unsupported"}']) {
      expect(() => endpointChatSettings(value)).toThrow(/^OPENAI_COMPATIBLE_CHAT_SETTINGS (?!.*canary)/);
    }
  });

  const smokeTransport = (fetcher: typeof fetch) => createProviderTransport({
    fetcher,
    policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 1234, servername: url.hostname }; } }
  });
  const MODEL = "local-test-model";
  const shown = (prompt: string) => prompt.slice(prompt.indexOf(": ") + 2);
  const base = { model: MODEL, profileStreaming: true, now: () => new Date("2026-12-13T00:00:00.000Z") };

  /** A server that speaks Chat Completions: a model list, and completions whole or streamed. */
  const chatServer = (options: Readonly<{ rejection?: { status: number; code: string }; rejectJsonObject?: boolean; reasoningField?: boolean; refuseUniqueItems?: boolean; refuseSchema?: (body: Record<string, any>) => boolean; ignoreSchema?: (body: Record<string, any>) => boolean; ownedBy?: string; text?: (body: Record<string, any>) => string | undefined }> = {}) => {
    const calls: { url: string; body: Record<string, any> | null }[] = [];
    // A server that answers a schema-bound request in the reasoning field leaves the content empty.
    const completion = (text: string, inReasoning = false) => ({ id: "chatcmpl-1", object: "chat.completion", model: MODEL,
      choices: [{ index: 0, message: inReasoning ? { role: "assistant", content: "", reasoning_content: text } : { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } });
    const chunk = (fields: Record<string, unknown>) => `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: MODEL, ...fields })}\n\n`;
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: String(url), body });
      if (String(url).endsWith("/models")) return Response.json({ object: "list", data: [{ id: MODEL, object: "model", ...(options.ownedBy ? { owned_by: options.ownedBy } : {}) }] });
      const warning = body.response_format?.type === "json_schema" && options.ignoreSchema?.(body)
        ? { warning: '199 omlx "response_format strict json_schema not enforced; output is best-effort"' } : undefined;
      if (options.rejectJsonObject && body.response_format?.type === "json_object") {
        return Response.json({ error: "'response_format.type' must be 'json_schema' or 'text'" }, { status: 400 });
      }
      if (body.response_format?.type === "json_schema" && options.rejection) {
        return Response.json({ error: { code: options.rejection.code, message: "PRIVATE grammar" } }, { status: options.rejection.status });
      }
      if (body.response_format?.type === "json_schema" && options.refuseSchema?.(body)) {
        return Response.json({ error: { code: "invalid_json_schema" } }, { status: 400 });
      }
      if (options.refuseUniqueItems && JSON.stringify(body.response_format ?? {}).includes("uniqueItems")) {
        return Response.json({ error: "Error in iterating prediction stream: ValueError: Unimplemented keys: [\"uniqueItems\"]" }, { status: 400 });
      }
      const user = String(body.messages.findLast((message: any) => message.role === "user").content);
      const text = options.text?.(body) ?? (body.response_format?.type === "json_schema" ? shown(user) : "{\"reached\": true}");
      const inReasoning = Boolean(options.reasoningField) && body.response_format?.type === "json_schema";
      if (!body.stream) return Response.json(completion(text, inReasoning), warning ? { headers: warning } : {});
      return new Response(chunk({ choices: [{ index: 0, delta: inReasoning ? { role: "assistant", reasoning_content: text.slice(0, 9) } : { role: "assistant", content: text }, finish_reason: null }] })
        + (inReasoning ? chunk({ choices: [{ index: 0, delta: { reasoning_content: text.slice(9) }, finish_reason: null }] }) : "")
        + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
        + chunk({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }) + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream", ...warning } });
    });
    return { calls, fetcher };
  };

  it.each([[[1, 2, 3]], [[1]], [[2]], [[1, 3]], [[]]] as [number[]][])("qualifies cast versions independently using exact evidence %#", async (supported) => {
    const observed: number[] = [];
    const { fetcher } = chatServer({ text(body) {
      const answer = JSON.parse(shown(body.messages.at(-1).content));
      observed.push(answer.version);
      if (!supported.includes(answer.version)) answer.characters[0].identityEvidence[0].quote = "Mira is";
      return JSON.stringify(answer);
    } });
    const transport = smokeTransport(fetcher as typeof fetch);
    try {
      const result = await probeEndpointSchemas({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234", operations: ["cast_discovery"], transport }, "legacy");
      for (const record of result.records) expect(record.routeConfigHash).toBe(capabilityRouteConfigHash({ streaming: true, textResponseFormatPolicy: "legacy" }));
      expect(observed).toEqual([1, 2, 3]);
      expect(result.records.map(record => record.schemaHash)).toEqual(supported.map(version =>
        getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v" + version).schemaHash));
      for (const record of result.records) expect(record).toMatchObject({ castEvidence: true, visibleAnswer: true });
    } finally { await transport.close(); }
  });

  it("defaults both smoke commands to Required and rejects unsupported policies", () => {
    expect(openAiSmokePolicy("legacy", ["cast_discovery"])).toBe("legacy");
    expect(() => openAiSmokePolicy("legacy", ["story", "cast_discovery"])).toThrow(/cast_discovery/);
    expect(() => openAiSmokePolicy("auto", ["cast_discovery"])).toThrow(/required/);
    expect(endpointSchemaPolicy(undefined)).toBe("required");
    expect(endpointSchemaPolicy("required")).toBe("required");
    expect(endpointSchemaPolicy("auto")).toBe("auto");
    expect(() => endpointSchemaPolicy("legacy")).toThrow(/required or auto/);
  });

  it("keeps independently verified v2 records but drops partial Auto v1 delivery evidence", async () => {
    const { fetcher } = chatServer({ refuseSchema: body => body.stream && body.response_format.json_schema.name === getProviderOutputSchema("story").name });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234", operations: ["story"], transport, schemaPolicy: "auto" });
    await transport.close();
    expect(result.records.map(record => record.version)).toEqual([2, 2]);
    expect(result.steps.at(-1)).toMatchObject({ status: "failed", streaming: true, name: getProviderOutputSchema("story").version });
    expect(result.steps.at(-1)?.detail).toMatch(/HTTP 400.*invalid_json_schema/);
  });

  it.each(["lmstudio", "openai_compatible"] as const)("issues usable Auto evidence for %s in both delivery modes", async providerType => {
    const { fetcher } = chatServer();
    const transport = smokeTransport(fetcher as typeof fetch);
    const input = { ...base, providerType, baseUrl: "http://server.test:1234", operations: ["story"] as const, transport };
    const result = providerType === "lmstudio"
      ? await probeEndpointSchemas(input, "auto")
      : await runEndpointSmoke({ ...input, schemaPolicy: "auto" });
    await transport.close();
    const capabilities = createProviderResponseFormatCapabilities(result);
    const routeConfigHash = capabilityRouteConfigHash({ streamingSupport: true, textResponseFormatPolicy: "auto" });
    const story = getProviderOutputSchema("story");
    expect(result.records.every(record => record.routeConfigHash === routeConfigHash)).toBe(true);
    const legacy = result.records.filter(record => record.version === 1);
    expect(legacy.map(record => record.streaming)).toEqual([false, true]);
    for (const record of legacy) {
      expect(record.schemaHash).toBe(story.schemaHash);
      const args = { ...record, advertisement: null, now: "2026-12-14T00:00:00.000Z" };
      expect(capabilities.eligibility(args).status).toBe("verified");
      expect(capabilities.eligibility({ ...args, routeConfigHash: capabilityRouteConfigHash({ streaming: true }) }).status).toBe("unknown");
    }
    expect(result.records.filter(record => record.version === 2)).toHaveLength(2);
  });

  it("writes no version 1 record for a server named oMLX, and binds the others to that name", async () => {
    const { calls, fetcher } = chatServer({ ownedBy: "omlx" });
    const transport = smokeTransport(fetcher as typeof fetch);
    try {
      const run = (compatibleServer?: "omlx" | "lmstudio") => runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234",
        operations: ["story"], transport, schemaPolicy: "auto", compatibleServer });
      const named = await run("omlx");
      expect(named.records.map(record => [record.version, record.streaming])).toEqual([[2, false], [2, true]]);
      for (const record of named.records) expect(record.routeConfigHash).toBe(capabilityRouteConfigHash({ streaming: true, textResponseFormatPolicy: "auto", compatibleServer: "omlx" }));
      expect(calls.some(call => call.body?.response_format?.json_schema?.name === getProviderOutputSchema("story").name)).toBe(false);
      expect(named.steps.at(-1)?.detail).toContain("no version 1 record for omlx");
      expect(named.steps[0]?.detail).not.toContain("OPENAI_COMPATIBLE_SERVER");
      // Without the name the list only gives a hint: a gateway can pass such a list on.
      const unnamed = await run();
      expect(unnamed.steps[0]?.detail).toContain("set OPENAI_COMPATIBLE_SERVER=omlx");
      expect(unnamed.records.filter(record => record.version === 1)).toHaveLength(2);
      // Another name changes no record, and the list still disagrees with it.
      const other = await run("lmstudio");
      const identity = (records: typeof other.records) => records.map(record => [record.version, record.streaming, record.schemaHash, record.routeConfigHash]);
      expect(identity(other.records)).toEqual(identity(unnamed.records));
      expect(other.steps[0]?.detail).toContain("set OPENAI_COMPATIBLE_SERVER=omlx");
    } finally { await transport.close(); }
    await expect(runEndpointSmoke({ ...base, providerType: "lmstudio", baseUrl: "http://server.test", operations: [], transport, compatibleServer: "omlx" })).rejects.toThrow(/OpenAI-compatible/);
  });

  it.each(["required", "auto"] as const)("writes no record for an answer without an enforced schema under %s, and tries the next form", async schemaPolicy => {
    const probe = async (ignoreSchema: (body: Record<string, any>) => boolean) => {
      const { fetcher } = chatServer({ ignoreSchema });
      const transport = smokeTransport(fetcher as typeof fetch);
      try {
        return await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234", operations: ["choices"], transport, schemaPolicy });
      } finally { await transport.close(); }
    };
    const never = await probe(() => true);
    expect(never.records).toEqual([]);
    const schemas = never.steps.filter(step => step.name.startsWith("choices-"));
    expect(schemas.length).toBeGreaterThan(1);
    for (const step of schemas) {
      expect(step).toMatchObject({ status: "failed", detail: expect.stringContaining(schemaPolicy === "required" ? "without enforcing the schema" : "schema_not_enforced") });
    }
    const first = getProviderOutputSchemaV2("choices");
    const second = await probe(body => isDeepStrictEqual(body.response_format.json_schema.schema, first.schema));
    expect(second.records).toEqual([expect.objectContaining({ version: 2, schemaHash: lmStudioOutputSchemaVersions("choices").at(-1)!.schemaHash })]);
    expect(second.records[0]!.schemaHash).not.toBe(first.schemaHash);
  });

  it("reads the server name from the environment and rejects an unknown one", () => {
    expect(endpointServer(undefined)).toBeUndefined();
    expect(endpointServer("")).toBeUndefined();
    for (const server of ["omlx", "lmstudio"]) expect(endpointServer(server)).toBe(server);
    expect(() => endpointServer("canary")).toThrow(/^OPENAI_COMPATIBLE_SERVER must be omlx or lmstudio, or unset(?!.*canary)/);
  });

  it("uses one compatible gateway for model discovery, Chat and verification", async () => {
    const { calls, fetcher } = chatServer();
    const transport = smokeTransport(fetcher as typeof fetch);
    try {
      const probe = (baseUrl: string) => runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl, operations: ["choices"], transport });
      await expect(probe("https://gateway.test/prefix?key=private")).rejects.toThrow("without credentials");
      expect(fetcher).not.toHaveBeenCalled();
      const direct = await probe("https://gateway.test/prefix/");
      const versioned = await probe("https://gateway.test/prefix/v1");
      expect(direct.records).toHaveLength(1);
      expect(direct.records).toEqual(versioned.records);
      expect([...new Set(calls.map(call => call.url))]).toEqual([
        "https://gateway.test/prefix/v1/models", "https://gateway.test/prefix/v1/chat/completions"
      ]);
    } finally { await transport.close(); }
  });

  it.each([403, 404])("reports HTTP %i for restricted listings and still verifies a direct model", async status => {
    const { fetcher } = chatServer();
    fetcher.mockResolvedValueOnce(new Response("private fixture", { status }));
    const transport = smokeTransport(fetcher as typeof fetch);
    try {
      const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test",
        operations: ["choices"], transport });
      expect(result.steps[0]).toMatchObject({ name: "models", status: "failed", detail: expect.stringContaining(`HTTP ${status}`) });
      expect(result.steps[0]?.detail).not.toContain("private");
      expect(result.steps.slice(1).every(step => step.status === "passed")).toBe(true);
      expect(result.records).toHaveLength(1);
    } finally { await transport.close(); }
  });

  it("prints the context limit for a compatible gateway that advertises max_model_len", async () => {
    const { fetcher } = chatServer();
    fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: MODEL, max_model_len: 49152 }] }));
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234", operations: [], transport });
    await transport.close();
    expect(result.steps[0]?.detail).toBe("1 listed, model not loaded, context length 49152");
  });

  it("checks an OpenAI-compatible server: models, the turns Nexus sends, a repeated prompt and one schema-bound request", async () => {
    const { calls, fetcher } = chatServer();
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", operations: ["choices"], transport });
    await transport.close();

    const schema = getProviderOutputSchemaV2("choices");
    expect(result.steps.map(step => [step.name, step.streaming, step.status])).toEqual([
      ["models", false, "passed"], ["story turn", false, "passed"], ["story turn", true, "passed"], ["authoring turn", false, "passed"],
      ["repeat 1", false, "passed"], ["repeat 2", false, "passed"], [schema.version, false, "passed"]
    ]);
    expect(result.steps[0]?.detail).toBe("1 listed, model not loaded, context length not stated");
    expect(result.steps[1]?.detail).toBe("JSON returned, stop reason stop, 12 input, 5 output tokens");
    expect(result.steps[4]?.detail).toContain("cached tokens not reported");
    expect(calls.map(call => call.url.replace("http://server.test:1234", ""))).toEqual(["/v1/models", ...Array(6).fill("/v1/chat/completions")]);
    // A story turn asks for a JSON object and writes the fields this provider type declares.
    expect(calls[1]!.body).toMatchObject({ model: MODEL, response_format: { type: "json_object" }, max_tokens: 4096 });
    expect(calls[2]!.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(calls[5]!.body).toEqual(calls[4]!.body);
    expect(calls[6]!.body!.response_format).toMatchObject({ type: "json_schema" });
    expect(result.records).toEqual([expect.objectContaining({
      version: 2, providerType: "openai_compatible", model: MODEL, operation: "choices", schemaHash: schema.schemaHash, streaming: false
    })]);
  });

  it("stops after a first story turn the server refuses, and keeps a key out of what it reports", async () => {
    const calls: string[] = [];
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return String(url).endsWith("/models") ? Response.json({ data: [{ id: MODEL }] })
        : Response.json({ error: { message: "Invalid token test-key." } }, { status: 401 });
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const reported: string[] = [];
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", apiKey: "test-key",
      operations: ["choices"], transport, report: step => reported.push(`${step.name}:${step.status}`) });
    await transport.close();
    expect(calls).toHaveLength(2);
    expect(reported).toEqual(["models:passed", "story turn:failed", "story turn:not_run", "authoring turn:not_run", "repeat 1:not_run", "repeat 2:not_run",
      `${getProviderOutputSchemaV2("choices").version}:not_run`]);
    expect(result.steps[1]?.detail).toContain("HTTP 401");
    expect(result.steps[1]?.detail).toContain("Check the provider credentials and permissions");
    expect(result.steps[1]?.detail).not.toContain("Invalid token");
    expect(JSON.stringify(result)).not.toContain("test-key");
    expect(result.records).toEqual([]);
  });

  it("uses the selected Chat fields on every probe and binds the record to the same settings", async () => {
    const { calls, fetcher } = chatServer();
    const transport = smokeTransport(fetcher as typeof fetch);
    const chatCompletions = { preset: "modern" as const, streamUsageOption: true, jsonObject: false };
    try {
      const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1",
        operations: ["choices"], chatCompletions, transport });
      expect(result.records).toHaveLength(1);
      expect(result.records[0]!.routeConfigHash).toBe(capabilityRouteConfigHash({ streaming: true, chatCompletions }));
      expect(result.records[0]!.routeConfigHash).not.toBe(capabilityRouteConfigHash({ streaming: true }));
      for (const { body } of calls.slice(1)) {
        expect(body!.messages[0].role).toBe("developer");
        expect(body!.max_completion_tokens).toBe(4096);
        expect(body).not.toHaveProperty("max_tokens");
        expect(body).not.toHaveProperty("temperature");
        if (body!.stream) expect(body!.stream_options).toEqual({ include_usage: true });
        expect(body!.response_format?.type).not.toBe("json_object");
      }
      expect(calls.at(-1)!.body!.response_format.type).toBe("json_schema");
    } finally { await transport.close(); }
  });

  it("passes a server that refuses the JSON-object format, because the adapter sends the turn again without it", async () => {
    const { calls, fetcher } = chatServer({ rejectJsonObject: true });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", operations: [], transport });
    await transport.close();
    expect(result.steps.map(step => step.status)).toEqual(Array(6).fill("passed"));
    const storyTurn = calls.slice(1, 3).map(call => call.body!.response_format?.type);
    expect(storyTurn).toEqual(["json_object", undefined]);
  });

  it.each([[400, "invalid_prompt"], [422, "bad_input"], [400, "insufficient_quota"], [429, "rate_limit_exceeded"] ] as const)(
    "does not requalify another form on %s %s", async (status, code) => {
      const { calls, fetcher } = chatServer({ rejection: { status, code } });
      const transport = smokeTransport(fetcher as typeof fetch);
      const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "https://server.test/v1", operations: ["story"], transport });
      await transport.close();
      expect(calls.filter(call => call.body?.response_format?.type === "json_schema")).toHaveLength(1);
      expect(result.records).toEqual([]);
      expect(result.steps.at(-1)?.status).toBe("failed");
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
    });

  it("stops on reasoning alone before a streamed turn or alternate schema", async () => {
    const { fetcher } = chatServer({ reasoningField: true });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", operations: ["story", "choices"], transport });
    await transport.close();
    expect(result.steps.slice(6).map(step => step.status)).toEqual(["failed", "failed"]);
    expect(result.records).toEqual([]);
  });

  it("falls back to the LM Studio form of a schema when an OpenAI-compatible server refuses a keyword, and the record is admitted unless the model list states parameters without the format", async () => {
    const { calls, fetcher } = chatServer({ refuseUniqueItems: true });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", operations: ["continuity_review", "choices"], transport });
    await transport.close();

    const form = lmStudioOutputSchemaVersions("continuity_review")[0]!;
    expect(result.steps.slice(6).map(step => [step.name, step.status])).toEqual([[form.version, "passed"], ["choices-v2", "passed"]]);
    expect(result.steps[6]?.detail).toContain("the server did not pass continuity-review-v2 (HTTP 400");
    expect(result.steps[6]?.detail).toContain("uniqueItems");
    // The registered schema is sent first; a schema the server takes is never replaced by its other form.
    expect(calls.slice(6).map(call => call.body!.response_format.json_schema.name)).toEqual([
      "infinite_quest_continuity_review_v2", form.name, "infinite_quest_choices_v2"
    ]);
    expect(result.records.map(record => record.schemaHash)).toEqual([form.schemaHash, getProviderOutputSchemaV2("choices").schemaHash]);

    // The record admits an OpenAI-compatible profile whose model list states no parameters, as a standard list does
    // not. A list that states parameters must name the format.
    expect(result.records[0]).toMatchObject({ visibleAnswer: true });
    const capabilities = createProviderResponseFormatCapabilities({ records: result.records });
    const eligibility = (supportedParameters: readonly string[] | null, providerType: "openai_compatible" | "openrouter" = "openai_compatible", advertised = true) => capabilities.eligibilityV2({
      advertisement: advertised ? { supportedParameters, discoveredAt: "2026-12-13T00:00:00.000Z" } : null,
      providerType, endpointIdentity: result.records[0]!.endpointIdentity, model: MODEL, routeConfigHash: result.records[0]!.routeConfigHash,
      adapterProtocol: "text-schema-adapter-v2", operation: "continuity_review", schemaHash: form.schemaHash, streaming: false, now: "2026-12-14T00:00:00.000Z"
    });
    if (result.records[0]?.version !== 2) throw new Error("Required must publish V2 evidence.");
    const { visibleAnswer: _visible, ...oldRecord } = result.records[0];
    const input = { ...oldRecord, advertisement: null, now: "2026-12-14T00:00:00.000Z" };
    expect(createProviderResponseFormatCapabilities({ records: [oldRecord] }).eligibilityV2(input).status).toBe("unknown");
    expect(capabilities.eligibilityV2({ ...input, endpointIdentity: "0".repeat(64) }).status).toBe("unknown");
    expect(eligibility(["response_format"])).toMatchObject({ status: "verified" });
    expect(eligibility(null)).toMatchObject({ status: "verified", verification: { schemaHash: form.schemaHash } });
    expect(eligibility(null, "openai_compatible", false)).toMatchObject({ status: "verified" });
    expect(eligibility(["temperature"])).toMatchObject({ status: "unsupported", reason: "not_advertised" });
    expect(eligibility([])).toMatchObject({ status: "unsupported", reason: "not_advertised" });
    // OpenRouter is unchanged: its model list is the evidence, and a list that states nothing leaves support unknown.
    expect(eligibility(null, "openrouter")).toMatchObject({ status: "unknown", reason: "missing_metadata" });
    expect(eligibility(null, "openrouter", false)).toMatchObject({ status: "unknown", reason: "missing_metadata" });
  });

  it.each([true, false])("qualifies one Story schema for every required delivery mode (streaming %s)", async profileStreaming => {
    const strict = openAiOutputSchemaVersions("story")[0]!;
    const { calls, fetcher } = chatServer({ refuseSchema: body => body.stream && body.response_format.json_schema.name !== strict.name });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, profileStreaming, providerType: "openai_compatible",
      baseUrl: "http://server.test:1234/v1", operations: ["story"], transport });
    await transport.close();
    const expected = profileStreaming ? strict : getProviderOutputSchemaV2("story");
    expect(result.records.map(record => [record.schemaHash, record.streaming])).toEqual(profileStreaming
      ? [[strict.schemaHash, false], [strict.schemaHash, true]] : [[expected.schemaHash, false]]);
    expect(calls.slice(6).map(call => Boolean(call.body?.stream))).toEqual(profileStreaming
      ? [false, true, false, true, false, true] : [false]);
    const capabilities = createProviderResponseFormatCapabilities(result);
    for (const record of result.records) {
      if (record.version !== 2) throw new Error("Required must publish V2 evidence.");
      const eligibility = (endpointIdentity: string) => capabilities.eligibilityV2({
        ...record, endpointIdentity, advertisement: null, now: "2026-12-14T00:00:00.000Z"
      });
      expect(eligibility(record.endpointIdentity).status).toBe("verified");
      expect(eligibility("b".repeat(64)).status).not.toBe("verified");
    }
  });

  it("does not retry or certify a schema after a streamed answer changes a tracker", async () => {
    const { calls, fetcher } = chatServer({ text: body => {
      if (!body.stream || body.response_format?.type !== "json_schema") return undefined;
      const answer = JSON.parse(shown(body.messages.at(-1).content));
      answer.tracker_updates = [];
      return JSON.stringify(answer);
    } });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible",
      baseUrl: "http://server.test:1234/v1", operations: ["story"], transport });
    await transport.close();
    expect(calls.slice(6)).toHaveLength(2);
    expect(result.steps.at(-1)).toMatchObject({ status: "failed", streaming: true, detail: expect.stringContaining("story_parser") });
    expect(result.records).toEqual([]);
  });

  it("stops after an accepted schema produces an invalid response", async () => {
    const { fetcher } = chatServer({ text: body => body.response_format?.type === "json_schema" ? "{}" : "{\"reached\": true}" });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", operations: ["continuity_review"], transport });
    await transport.close();
    expect(result.steps.slice(6).map(step => [step.name, step.status])).toEqual([
      ["continuity-review-v2", "failed"]
    ]);
    expect(result.records).toEqual([]);
  });

  it("fails an OpenAI-compatible story turn that returns no JSON, and a model the server does not list", async () => {
    const { fetcher } = chatServer({ text: () => "Reached." });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, model: "other-model", providerType: "openai_compatible", baseUrl: "http://server.test:1234/v1", operations: [], transport });
    await transport.close();
    expect(result.steps[0]).toMatchObject({ status: "failed", detail: "1 listed, the named model is not among them" });
    expect(result.steps[1]).toMatchObject({ status: "failed", detail: expect.stringContaining("no JSON returned") });
  });

  it.each(["lmstudio", "openai_compatible"] as const)("shares the schema-only stopping rule for %s", async providerType => {
    for (const options of [{ reasoningField: true }, { rejection: { status: 422, code: "invalid_prompt" } }]) {
      const { calls, fetcher } = chatServer(options);
      const transport = smokeTransport(fetcher as typeof fetch);
      const result = await probeEndpointSchemas({ ...base, providerType, baseUrl: "http://server.test:1234", operations: ["story"], transport }, "required");
      await transport.close();
      expect(calls).toHaveLength(1);
      expect(result.steps[0]?.status).toBe("failed");
      expect(result.records).toEqual([]);
    }
  });

  it("checks an LM Studio server: story turns on the native API without storing them, and schema-bound requests on Chat Completions", async () => {
    const calls: { path: string; body: Record<string, any> | null }[] = [];
    const nativeResult = (text: string) => ({ model_instance_id: MODEL, output: [{ type: "message", content: text }],
      stats: { input_tokens: 12, total_output_tokens: 5 }, response_id: "resp_1" });
    const event = (type: string, fields: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const path = new URL(String(url)).pathname;
      calls.push({ path, body });
      if (path === "/api/v1/models") return Response.json({ models: [{ type: "llm", key: MODEL, loaded_instances: [{ id: MODEL, config: { context_length: 32768 } }] }] });
      if (path === "/v1/chat/completions") {
        return Response.json({ id: "chatcmpl-1", model: MODEL, usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
          choices: [{ index: 0, message: { role: "assistant", content: shown(String(body.messages.at(-1).content)) }, finish_reason: "stop" }] });
      }
      const text = "{\"reached\": true}";
      if (!body.stream) return Response.json(nativeResult(text));
      return new Response(event("chat.start") + event("message.delta", { content: text }) + event("chat.end", { result: nativeResult(text) }),
        { headers: { "content-type": "text/event-stream" } });
    });
    const transport = smokeTransport(fetcher as typeof fetch);
    const result = await runEndpointSmoke({ ...base, providerType: "lmstudio", baseUrl: "http://server.test:1234", operations: ["choices"], transport });
    await transport.close();

    const schema = lmStudioOutputSchemaVersions("choices")[0]!;
    expect(result.steps.map(step => [step.name, step.streaming, step.status])).toEqual([
      ["models", false, "passed"], ["story turn", false, "passed"], ["story turn", true, "passed"], ["authoring turn", false, "passed"],
      ["repeat 1", false, "passed"], ["repeat 2", false, "passed"], [schema.version, false, "passed"]
    ]);
    expect(result.steps[0]?.detail).toBe("1 listed, model loaded, context length 32768");
    const chats = calls.filter(call => call.path === "/api/v1/chat").map(call => call.body!);
    // Story turns are not stored; the authoring turn is, because world authoring continues stored chats.
    expect(chats.map(body => [body.store, body.stream])).toEqual([[false, false], [false, true], [true, false], [false, false], [false, false]]);
    expect(chats[0]).not.toHaveProperty("response_format");
    expect(calls.at(-1)).toMatchObject({ path: "/v1/chat/completions", body: { response_format: { type: "json_schema" } } });
    expect(result.records).toEqual([expect.objectContaining({ providerType: "lmstudio", operation: "choices", schemaHash: schema.schemaHash })]);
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
        expect(validateResponse(operation, decoded, original), schema.version).toEqual({ ok: true });
      }
    }
  });
});

describe("OpenRouter smoke test", () => {
  const target = { model: "vendor/primary", route: "example/fp8", markerModel: "vendor/marked", automaticModel: "vendor/auto-cache", apiKey: "secret-canary" };
  const smokeTransport = (fetcher: typeof fetch) => createProviderTransport({
    fetcher,
    policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } }
  });

  it("stops before even looking up cache models if the first turn fails and keeps private text out of diagnostics", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: { message: target.apiKey } }, { status: 401 }));
    const transport = smokeTransport(fetcher);
    const report = vi.fn();
    const result = await runOpenRouterSmoke({ ...target, transport, report });
    await transport.close();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.steps[0]?.status).toBe("failed");
    expect(result.steps.length).toBeGreaterThan(providerOutputSchemaOperationV2Schema.options.length);
    expect(result.steps.slice(1).every(step => step.status === "not_run")).toBe(true);
    expect(result.records).toEqual([]);
    expect(JSON.stringify([result, report.mock.calls])).not.toContain(target.apiKey);
  });

  async function run(change?: (body: Record<string, any>, answer: Record<string, any>) => void,
    settings: { automaticModel?: string; castPolicy?: "sentence_v2" } = {}) {
    const bodies: Record<string, any>[] = [];
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [
        { id: target.markerModel, pricing: { input_cache_write_1h: "0.000001" } },
        { id: target.automaticModel, pricing: { input_cache_write: "0" } }
      ] });
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const prompt = String(body.messages[1].content);
      const content = body.response_format?.type === "json_schema" ? prompt.slice(prompt.indexOf(": ") + 2) : '{"reached":true}';
      const repeat = bodies.filter(item => item.model === body.model).length > 1;
      const answer = { id: "gen-1", provider: target.route, model: body.model, content, finish_reason: "stop",
        usage: { prompt_tokens: 5000, completion_tokens: 12, total_tokens: 5012, cost: 0.000023,
          prompt_tokens_details: { cached_tokens: repeat ? 4096 : 0, ...(body.model === target.markerModel ? { cache_write_tokens: repeat ? 0 : 4096 } : {}) } } };
      change?.(body, answer);
      const { content: text, finish_reason, usage, ...identity } = answer;
      if (!body.stream) return Response.json({ ...identity, usage, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason }] });
      const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
      return new Response(event({ id: answer.id, model: body.model, provider: target.route, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })
        + event({ ...identity, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
        + event({ ...identity, choices: [{ index: 0, delta: {}, finish_reason }] })
        + event({ ...identity, choices: [], usage }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    const transport = smokeTransport(fetcher);
    try {
      const result = await runOpenRouterSmoke({ ...target, ...settings, transport });
      expect(fetcher.mock.calls[0]?.[0].toString()).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer " + target.apiKey);
      return { ...result, bodies };
    } finally {
      await transport.close();
    }
  }

  it("sends current whole and streamed requests, reports costs and repeats the same long prompt with inventory-selected markers", async () => {
    const { steps, bodies } = await run();
    expect(bodies.every(body => body.max_completion_tokens === 2048 && !("max_tokens" in body) && !("stream_options" in body))).toBe(true);
    expect(bodies[1]?.stream).toBe(true);
    for (const step of steps.slice(0, 2)) expect(step.detail).toMatch(/input 5000, output 12.*cost 0.000023 USD/);
    const marked = bodies.filter(body => body.model === target.markerModel);
    const automatic = bodies.filter(body => body.model === target.automaticModel);
    expect(marked).toHaveLength(2);
    expect(automatic).toHaveLength(2);
    expect(marked[0]).toEqual(marked[1]);
    expect(automatic[0]).toEqual(automatic[1]);
    const blocks = marked[0]?.messages[1].content;
    expect(blocks[0].text.length).toBeGreaterThan(16_000);
    expect(blocks[0].cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(automatic)).not.toContain("cache_control");
    expect(automatic[0]?.messages[1].content).toBe(blocks[0].text + blocks[1].text);
    const details = steps.map(step => step.detail).join("\n");
    expect(details).toContain("cache read 0, cache write 4096");
    expect(details).toContain("cache read 4096, cache write 0");
    expect(details).toContain("cache read 4096, cache write unreported");
  });

  it("qualifies every operation, including both Story delivery modes, for the pinned route and loads the records", async () => {
    const { steps, bodies, records } = await run();
    expect(steps.filter(step => step.status !== "passed")).toEqual([]);
    const operations = providerOutputSchemaOperationV2Schema.options;
    expect(records).toHaveLength(operations.length + 1);
    expect(records.filter(row => !row.streaming).map(row => row.operation)).toEqual(operations);
    expect(records.filter(row => row.streaming).map(row => row.operation)).toEqual(["story"]);
    expect(records.find(row => row.operation === "cast_discovery")?.castEvidence).toBe(true);
    const requests = bodies.filter(body => body.response_format?.type === "json_schema");
    expect(requests).toHaveLength(records.length);
    for (const body of requests) {
      expect(body.provider).toEqual({ only: [target.route], require_parameters: true });
      expect(body.response_format.json_schema.strict).toBe(true);
    }
    const path = join(tmpdir(), "openrouter-smoke-" + crypto.randomUUID() + ".json");
    try {
      await writeFile(path, JSON.stringify(records));
      expect(loadSchemaVerificationFile(path).records).toEqual(records);
    } finally {
      await unlink(path);
    }
  });

  it("withholds only failed evidence, including wrong routes, model substitutions, incomplete answers and altered cast quotes", async () => {
    const { records, steps } = await run((body, answer) => {
      const name = body.response_format?.json_schema?.name ?? "";
      if (name.includes("cast_discovery")) answer.content = answer.content.replace("Mira is missing.", "A different sentence.");
      if (name.includes("choices")) answer.provider = target.apiKey;
      if (name.includes("continuity_review")) answer.model = target.apiKey;
      if (name.includes("world_outline")) answer.finish_reason = "length";
      if (name.includes("source_character")) answer.content = target.apiKey;
    });
    const failed = ["cast_discovery", "choices", "continuity_review", "world_outline", "source_character"];
    expect(steps.filter(step => step.status === "failed")).toHaveLength(failed.length);
    expect(records.some(row => failed.includes(row.operation))).toBe(false);
    expect(JSON.stringify([steps, records])).not.toContain(target.apiKey);
  });

  it("refuses unsafe targets before spending or echoing the key into a report or a record", async () => {
    const fetcher = vi.fn(async () => Response.json({}));
    const transport = smokeTransport(fetcher);
    for (const invalid of [{ route: target.apiKey }, { model: "openrouter/auto" }, { model: "@preset/my-preset" },
      { model: "vendor/" + target.apiKey }, { markerModel: target.automaticModel }, { apiKey: "" }]) {
      await expect(runOpenRouterSmoke({ ...target, ...invalid, transport })).rejects.toThrow(/^Invalid OpenRouter smoke settings\.$/);
    }
    await transport.close();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("stops on a successful HTTP response from the wrong model and distinguishes missing usage from zero", async () => {
    const { bodies, steps } = await run((_body, answer) => { answer.model = target.apiKey; delete answer.usage; });
    expect(bodies).toHaveLength(1);
    expect(steps[0]).toMatchObject({ status: "failed", detail: expect.stringMatching(/input unreported.*cost unreported/) });
    expect(JSON.stringify(steps)).not.toContain(target.apiKey);
  });

  it("checks sentence evidence independently of cache misses and skips a mismatched model listing", async () => {
    const { steps, bodies, records } = await run((body, answer) => {
      if (body.model === target.markerModel) answer.usage.prompt_tokens_details.cached_tokens = 0;
    }, { automaticModel: "vendor/absent", castPolicy: "sentence_v2" });
    expect(steps.filter(step => step.name.includes("cache")).map(step => step.status)).toEqual(["passed", "failed", "failed", "not_run"]);
    expect(bodies.some(body => body.model === "vendor/absent")).toBe(false);
    expect(records.find(row => row.operation === "cast_discovery")).toMatchObject({
      castEvidence: true, schemaHash: getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v2").schemaHash
    });
  });

  it.each(["model", "provider"])("rejects a streamed %s change after a matching role frame", async field => {
    const { steps, records } = await run((body, answer) => {
      if (body.stream && body.response_format?.type === "json_schema") answer[field] = "other/identity";
    });
    expect(steps.filter(step => step.status === "failed")).toMatchObject([{ streaming: true }]);
    expect(records.some(row => row.streaming)).toBe(false);
    expect(records.some(row => row.operation === "story" && !row.streaming)).toBe(true);
  });
});

describe("Manifest smoke", () => {
  const base = { model: "local/widget", baseUrl: "https://gateway.test/v1", apiKey: "test-key", profileStreaming: true };
  const run = async (fetcher: typeof fetch, operations: readonly ProviderOutputSchemaOperationV2[] = ["choices"]) => {
    const transport = createProviderTransport({
      fetcher,
      policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } }
    });
    try { return await runManifestSmoke({ ...base, operations, transport }); }
    finally { await transport.close(); }
  };

  it("stops after the first failed turn and reports only safe headers and a bounded failure", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: { message: "PRIVATE " + base.apiKey } }, {
      status: 401, headers: { "x-manifest-provider": "manifest", "x-manifest-reason": "PRIVATE", "x-manifest-model": base.apiKey }
    }));
    const result = await run(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.steps[0]).toMatchObject({ name: "named turn", status: "failed", detail: expect.stringMatching(/401.*X-Manifest-Provider=manifest/) });
    expect(result.steps).toHaveLength(9);
    expect(result.steps.slice(1).every(step => step.status === "not_run")).toBe(true);
    expect(result.records).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/test-key|PRIVATE/);
  });

  const upstream = "custom:00000000-0000-4000-8000-000000000123";
  function gateway(mutate?: (body: Record<string, any>, headers: Headers) => string | Response | undefined) {
    const requests: { body: Record<string, any>; headers: Headers }[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      expect(String(url)).toBe(base.baseUrl + "/chat/completions");
      const body = JSON.parse(String(init?.body));
      requests.push({ body, headers: new Headers(init?.headers) });
      const headers = new Headers({ "x-manifest-provider": upstream, "x-manifest-model": upstream + "/widget",
        "x-manifest-tier": body.model === "auto" ? "simple" : "direct", "x-manifest-reason": "PRIVATE" });
      const answer = mutate?.(body, headers);
      if (answer instanceof Response) return answer;
      const format = body.response_format;
      const marker = format?.json_schema?.schema?.properties?.marker?.enum?.[0];
      const user = body.messages.at(-1).content;
      const content = answer ?? (marker ? JSON.stringify({ marker }) : format?.type === "json_schema" ? user.slice(user.indexOf(": ") + 2)
        : format ? '{"reached":true}' : "PRIVATE");
      const usage = { prompt_tokens: 3000, completion_tokens: 3, total_tokens: 3003,
        cost: 0, prompt_tokens_details: { cached_tokens: requests.length === 8 ? 2500 : 0 } };
      const chunk = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";
      if (body.stream) {
        headers.set("content-type", "text/event-stream");
        return new Response(chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
          + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
          + (body.model === "auto" ? chunk({ choices: [], usage }) : "") + "data: [DONE]\n\n", { headers });
      }
      return Response.json({ model: "widget", choices: [{ message: { content }, finish_reason: "stop" }], usage }, { headers });
    };
    return { requests, fetcher };
  }

  it("checks named and auto delivery, both response formats and a real repeat under one session key", async () => {
    const { fetcher, requests } = gateway();
    const result = await run(fetcher, []);
    expect(requests).toHaveLength(8);
    expect(requests.every(req => req.headers.get("authorization") === "Bearer " + base.apiKey)).toBe(true);
    expect(requests.slice(0, 4).map(({ body }) => [body.model, !!body.stream, body.response_format])).toEqual([
      [base.model, false, undefined], [base.model, true, undefined], ["auto", false, undefined], ["auto", true, undefined]
    ]);
    expect(result.steps[1]?.detail).toMatch(/X-Manifest-Tier=direct.*usage unreported.*cost unreported/);
    expect(result.steps[3]?.detail).toMatch(/X-Manifest-Tier=simple.*usage reported.*cost reported/);
    expect(requests[4]!.body.response_format).toEqual({ type: "json_object" });
    const control = requests[5]!.body;
    expect(control.response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
    const marker = control.response_format.json_schema.schema.properties.marker.enum[0];
    expect(marker).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(control.messages)).not.toContain(marker);
    const session = requests[6]!.headers.get("x-session-key")!;
    expect(session).toMatch(/^[0-9a-f]{64}$/);
    expect(requests[7]!.headers.get("x-session-key")).toBe(session);
    expect(requests[6]!.body).toEqual(requests[7]!.body);
    expect(JSON.stringify(requests[7]!.body.messages).length).toBeGreaterThan(8000);
    expect(result.steps[6]?.detail).toContain("cached tokens 0");
    expect(result.steps[7]?.detail).toContain("cached tokens 2500");
    expect(result.steps.every(step => step.status === "passed")).toBe(true);
    expect(result.records).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|test-key/);
    expect(JSON.stringify(result)).not.toContain(session);
  });

  it("verifies the requested named route against the serving headers, per operation and delivery mode", async () => {
    const { requests, fetcher } = gateway();
    const result = await run(fetcher, ["story", "choices", "continuity_review"]);
    expect(result.steps.slice(8)).toMatchObject(Array.from({ length: 4 }, () => ({ status: "passed" })));
    expect(requests.slice(8).map(({ body }) => [body.model, !!body.stream])).toEqual([
      [base.model, false], [base.model, true], [base.model, false], [base.model, false]
    ]);
    const path = join(tmpdir(), "manifest-smoke-" + crypto.randomUUID() + ".json");
    await writeFile(path, JSON.stringify(result.records));
    try {
      const registry = loadSchemaVerificationFile(path);
      expect(registry.records.map(r => [r.operation, r.streaming])).toEqual([
        ["story", false], ["story", true], ["choices", false], ["continuity_review", false]
      ]);
      for (const [index, record] of result.records.entries()) {
        const schema = openAiOutputSchemaVersions(record.operation)[0]!;
        expect(requests[8 + index]!.body.response_format.json_schema).toMatchObject({ strict: true, schema: schema.schema });
        expect(record).toMatchObject({ version: 2, providerType: "manifest", model: base.model, visibleAnswer: true,
          manifestUpstreamHash: manifestUpstreamHash(upstream, upstream + "/widget"), schemaHash: schema.schemaHash,
          routeConfigHash: capabilityRouteConfigHash({ streaming: true, textResponseFormatPolicy: "required" }) });
      }
    } finally { await unlink(path); }
  });

  it.each(["bad marker", "missing provider", "fallback", "HTTP rejection"])("skips operation probes after %s on the control", async mode => {
    const { requests, fetcher } = gateway((body, headers) => {
      if (body.response_format?.type === "json_object") return "not JSON";
      if (body.response_format?.type !== "json_schema") return;
      if (mode === "bad marker") return '{"marker":"wrong"}';
      if (mode === "missing provider") headers.delete("x-manifest-provider");
      if (mode === "fallback") headers.set("x-manifest-fallback-index", "0");
      if (mode === "HTTP rejection") return Response.json({ error: { message: "PRIVATE response_format" } }, { status: 400, headers });
      return;
    });
    const result = await run(fetcher, ["story", "choices"]);
    expect(requests).toHaveLength(8);
    expect(result.steps.slice(4).map(step => step.status)).toEqual(["failed", "failed", "passed", "passed", "not_run", "not_run", "not_run"]);
    expect(result.records).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  it.each(["changed provider", "changed model", "fallback", "HTTP rejection", "reasoning only", "invalid JSON", "tracker lost"])(
    "never promotes a passing control to evidence after %s on a real schema", async mode => {
      const { requests, fetcher } = gateway((body, headers) => {
        const schema = body.response_format?.json_schema;
        if (!schema || schema.name === "manifest_probe" || body.stream) return;
        if (mode === "changed provider") headers.set("x-manifest-provider", "other");
        if (mode === "changed model") headers.set("x-manifest-model", "other/model");
        if (mode === "fallback") headers.set("x-manifest-fallback-index", "0");
        if (mode === "HTTP rejection") return Response.json({ error: { message: "PRIVATE" } }, { status: 400, headers });
        if (mode === "reasoning only") return Response.json({
          choices: [{ message: { content: "", reasoning_content: "PRIVATE" }, finish_reason: "stop" }]
        }, { headers });
        if (mode === "invalid JSON") return "PRIVATE";
        if (mode === "tracker lost") {
          const user = body.messages.at(-1).content;
          return JSON.stringify({ ...JSON.parse(user.slice(user.indexOf(": ") + 2)), tracker_updates: [] });
        }
        return;
      });
      const result = await run(fetcher, ["story"]);
      expect(requests).toHaveLength(10);
      expect(result.steps.slice(8).map(step => step.status)).toEqual(["failed", "passed"]);
      expect(result.records).toMatchObject([{ operation: "story", streaming: true }]);
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
    });

  it("qualifies every registered operation and each version that a job names when run without a filter", async () => {
    const { fetcher } = gateway();
    const operations = providerOutputSchemaOperationV2Schema.options;
    const result = await run(fetcher, operations);
    expect(result.steps.filter(step => step.status !== "passed")).toEqual([]);
    expect(result.records.map(record => record.operation)).toEqual(
      operations.flatMap(operation => ["cast_discovery", "illustration_prompt_refinement"].includes(operation) ? [operation, operation, operation]
        : operation === "story" ? [operation, operation] : [operation])
    );
    expect(result.records.filter(record => record.castEvidence)).toHaveLength(3);
  });

  it("stops if a successful HTTP status carries no visible first answer", async () => {
    const { fetcher, requests } = gateway(() => "   ");
    const result = await run(fetcher);
    expect(result.steps[0]?.status).toBe("failed");
    expect(requests).toHaveLength(1);
    expect(result.records).toEqual([]);
  });

  it("rejects an unexpected completion reason even if the payload is otherwise valid", async () => {
    const { fetcher } = gateway((body, headers) => {
      if (body.response_format?.type !== "json_schema" || body.response_format.json_schema.name === "manifest_probe") return;
      const user = body.messages.at(-1).content;
      return Response.json({ choices: [{ message: { content: user.slice(user.indexOf(": ") + 2) }, finish_reason: "tool_calls" }] }, { headers });
    });
    const result = await run(fetcher);
    expect(result.steps.at(-1)?.status).toBe("failed");
    expect(result.records).toEqual([]);
  });
});
