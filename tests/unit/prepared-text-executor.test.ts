import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deriveTextExecutionPlan, textExecutionPlanHash, textExecutionRouteBasisHash, type TextExecutionPlan } from "../../packages/contracts/src/text-execution-plan.js";
import { bindFrozenResponseContractInvocationV2, frozenResponseContractsV2SelectionHash } from "../../packages/contracts/src/generation-response-contract.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import { prepareAuthoringResponseContractExecution, prepareDirectAuthoringTextExecution } from "../../services/runtime/src/authoring-text-execution-preparation.js";
import { createCastDiscoveryExtractor, prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { createIllustrationPromptRefinementAdapter } from "../../services/runtime/src/illustration-platform-adapter.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { getProviderOutputSchemaV2, lmStudioSchemaFormOf, responseContractOperationV2Schema } from "../../packages/contracts/src/provider-output-schema.js";
import { serializeCheckedBoundFrozenPresetProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { captureProviderFailure } from "../../packages/story-engine/src/provider-failure-diagnostics.js";
import { PreparedResponseContractError } from "../../packages/story-engine/src/provider-response-format.js";
import type {
  PhysicalAttemptRecord,
  PhysicalAttemptRepository
} from "../../packages/story-engine/src/preset-route-execution.js";
import {
  callTextProvider,
  createProviderTransport,
  type ProviderRequest,
  type ProviderResult
} from "../../packages/story-engine/src/providers.js";
import { runOpenAiSmoke } from "../../scripts/lib/openai-smoke.js";
import { runEndpointSmoke } from "../../scripts/lib/endpoint-smoke.js";
import { createPreparedTextExecutor } from "../../services/runtime/src/prepared-text-executor.js";
import { createSharedTextProviderCapacity } from "../../services/runtime/src/text-provider-capacity.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function plan(): TextExecutionPlan {
  const draft = {
    version: 2 as const,
    selection: { kind: "model" as const, modelId: "model-a" },
    preset: null,
    candidates: [
      { modelId: "model-a", providerPolicy: { only: ["route-a"] }, contextWindowTokens: 8_000, maxOutputTokens: 1_000 },
      { modelId: "model-b", providerPolicy: { only: ["route-b"] }, contextWindowTokens: 8_000, maxOutputTokens: 1_000 }
    ],
    presetSystemPrompt: "",
    parameters: { temperature: 0.2 },
    prompt: "Write the next turn.",
    promptHash: hash("Write the next turn."),
    endpointReference: "endpoint-a",
    credentialReference: "profile-a",
    profileRevision: "profile-v1",
    authorityRevision: "authority-v1",
    requestTimeoutMs: 2_000,
    protocolVersion: "story-v2",
    planHash: "0".repeat(64)
  };
  return { ...draft, planHash: textExecutionPlanHash(draft) };
}

function result(): ProviderResult {
  return {
    content: "accepted", responseId: "response-a", finishReason: "stop", outputLimited: false,
    modelInstanceId: "instance-a", returnedModel: "model-a", returnedProviderRoute: "route-a",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {}
  };
}

function repository(recordOutput: PhysicalAttemptRepository["recordOutput"], summarize?: PhysicalAttemptRepository["summarize"]): PhysicalAttemptRepository {
  let row: PhysicalAttemptRecord | null = null;
  return {
    async summarize(scope) {
      if (summarize) return summarize(scope);
      return { attemptCount: row ? 1 : 0, completedCount: row?.status === "completed" ? 1 : 0,
        observedUsage: { inputTokens: null, outputTokens: null, totalTokens: null },
        usageCoverage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCosts: [] };
    },
    async reserve(input) {
      if (row?.candidateOrdinal === input.candidateOrdinal) return row;
      row = {
        id: `attempt-${input.candidateOrdinal}`, status: "reserved", logicalReservation: input.logicalReservation,
        planProvenance: input.planProvenance, candidateOrdinal: input.candidateOrdinal, candidate: input.candidate,
        request: input.request, emittedOutput: false
      };
      return row;
    },
    async markDispatched() {
      row = row ? { ...row, status: "dispatched" } : null;
      return row;
    },
    async recordResponseStart() { return row; },
    recordOutput,
    async complete(_reservation, _attemptId, completion) {
      row = row ? { ...row, status: "completed", emittedOutput: completion.emittedOutput } : null;
      return row;
    }
  };
}

function executionInput(onChunk: (delta: string, accumulated: string) => void | Promise<void>) {
  const body = JSON.stringify({ model: "model-a" });
  return {
    plan: plan(), operation: "story_generation" as const,
    ownerUserId: "00000000-0000-4000-8000-000000000001", providerProfileId: "profile-a",
    request: { systemPrompt: "System.", input: "Act.", onChunk },
    preparedRequest: { body, payloadHash: hash(body), operation: "story generation" as const, budgetAudit: null },
    logicalReservation: {
      kind: "direct" as const, ownerUserId: "00000000-0000-4000-8000-000000000001",
      requestScopeId: randomUUID(), invocationId: randomUUID(), operation: "initial" as const
    }
  };
}

function authority(execute: (request: ProviderRequest) => Promise<ProviderResult>) {
  return {
    id: "profile-a", name: "Profile", providerRole: "text" as const, providerType: "openrouter" as const,
    model: "model-a", contextWindowTokens: 8_000, maxOutputTokens: 1_000, temperature: 0.2,
    requestTimeoutMs: 2_000, endpointIdentity: "endpoint-a", configuration: {}, authorityRevision: "authority-v1",
    execute
  };
}

/** Reusable preset-route fixture: dispatches a frozen review request and captures the prepared body the fake transport received. */
async function runPresetFixture(options: Readonly<{
  responseCache?: TextExecutionPlan["responseCache"];
  bypassResponseCache?: boolean;
  providerPolicy?: TextExecutionPlan["candidates"][number]["providerPolicy"];
  fallback?: boolean;
  profileId?: string;
}>) {
  const maxOutputTokens = 8_000;
  const routeDraft = {
    version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "review" },
    preset: { slug: "review", versionId: "v1", configHash: hash("preset") },
    candidates: [
      { modelId: "model-a", providerPolicy: options.providerPolicy ?? { only: ["route-a"] }, contextWindowTokens: 65_536, maxOutputTokens },
      ...(options.fallback ? [{ modelId: "model-b", providerPolicy: { only: ["route-b"] }, contextWindowTokens: 65_536, maxOutputTokens }] : [])
    ],
    presetSystemPrompt: "Review instructions.", parameters: { temperature: 0.2 }, endpointReference: "endpoint-a",
    ...(options.responseCache === undefined ? {} : { responseCache: options.responseCache }),
    credentialReference: "profile-a", profileRevision: "profile-v1", authorityRevision: "authority-v1",
    requestTimeoutMs: 2_000, protocolVersion: "text-schema-adapter-v2"
  };
  const routeBasis = { ...routeDraft, routeBasisHash: textExecutionRouteBasisHash({ ...routeDraft, routeBasisHash: hash("basis") }) };
  const invocationKey = "continuity_review:nonstream" as const;
  const operation = "story_continuity_review" as const;
  const policy = {
    version: 2 as const, policy: "required" as const, providerProfileId: "11111111-1111-4111-8111-111111111111",
    admission: { mode: "json_schema" as const, basis: "preset_trusted" as const },
    authority: { kind: "preset_trusted" as const, routeBasisHash: routeBasis.routeBasisHash, selection: routeBasis.selection,
      endpointReference: "endpoint-a", credentialReference: "profile-a", authorityRevision: "authority-v1", profileRevision: "profile-v1" },
    operationClosureVersion: 2 as const, invocationKeys: [invocationKey]
  };
  const schema = getProviderOutputSchemaV2("continuity_review");
  const selected = {
    version: 2 as const, queuedPolicy: policy, selectedAt: "2026-09-22T00:00:00.000Z", capabilityEvidenceHash: hash("capability"),
    contracts: { [invocationKey]: { version: 2 as const, mode: "json_schema" as const, admission: policy.admission,
      operation: "continuity_review" as const, streaming: false, forbidFormatFallback: true as const,
      schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
      authority: { kind: "preset_trusted" as const, routeBasisHash: routeBasis.routeBasisHash } } }
  };
  const frozen = { ...selected, selectionHash: frozenResponseContractsV2SelectionHash(selected) };
  const trustedOperationPrompt = "Check the final story.";
  const reviewPlan = deriveTextExecutionPlan(routeBasis, trustedOperationPrompt);
  const request = { systemPrompt: reviewPlan.prompt, input: "Complete evidence. ".repeat(2_500), budgetOutput: { kind: "continuity_review" as const } };
  const expectedOutputTokens = Math.min(maxOutputTokens, 16_384);
  const preparedRequest = serializeCheckedBoundFrozenPresetProviderRequest({
    providerType: "openrouter", baseUrl: "", model: "model-a", contextWindowTokens: 65_536, maxOutputTokens, temperature: 0.2
  }, request, { frozen, routeBasis, plan: reviewPlan, invocationKey, operation, trustedOperationPrompt }, {
    inputLimit: 65_536 - expectedOutputTokens, count: (value) => Math.ceil(value.length / 3), output: request.budgetOutput
  });
  const sent: ProviderRequest[] = [];
  const executor = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async (_owner, _profile, model) => ({
    ...authority(async (request) => {
      sent.push(request);
      if (options.fallback && model === "model-a") {
        throw Object.assign(new Error("Busy"), { providerFailure: captureProviderFailure({
          source: "http_error", httpStatus: 429, headers: null, body: {}, bodyStatus: "parsed", observedAt: new Date(),
          knownProviderNames: [], successfulResponseStarted: false, emittedOutput: false
        }) });
      }
      return { ...result(), returnedModel: model, returnedProviderRoute: model === "model-a" ? "route-a" : "route-b" };
    }),
    model,
    ...(options.profileId ? { id: options.profileId } : {})
  }) });
  await executor.execute({ ...executionInput(vi.fn()), plan: reviewPlan, operation, request, preparedRequest,
    ...(options.profileId ? { providerProfileId: options.profileId } : {}),
    routeBasis, frozenResponseContracts: frozen, invocationKey, trustedOperationPrompt,
    ...(options.bypassResponseCache ? { bypassResponseCache: true } : {})
  });
  return { prepared: sent[0]!.preparedRequest!, sent, reviewPlan };
}

describe("frozen contracts in prepared dispatch", () => {
  const ownerUserId = randomUUID(), model = "model-a";
  function fixture(operation: "cast_suggestion" | "cast_discovery" | "illustration_prompt_refinement",
    answer: unknown, providerType: "openai_compatible" | "openai" = "openai_compatible") {
    const schema = providerType === "openai" ? getProviderOutputSchemaV2(operation)
      : lmStudioSchemaFormOf(getProviderOutputSchemaV2(operation))!;
    const calls: { url: string; body: string }[] = [];
    const transport = createProviderTransport({
      policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } },
      fetcher: async (url, init) => {
        calls.push({ url: String(url), body: String(init?.body) });
        return Response.json({ id: "response-a", model, ...(providerType === "openai"
          ? { status: "completed", output: [{ type: "reasoning", text: "PRIVATE" }, { type: "message", content: [answer] }] }
          : { choices: [{ message: answer, finish_reason: "stop" }] }) });
      }
    });
    const profile = { providerType, baseUrl: "https://provider.test/v1", model, contextWindowTokens: 32_768,
      maxOutputTokens: 2_048, temperature: 0.2 };
    const execute = vi.fn((request: ProviderRequest) => callTextProvider(profile, request, transport));
    const execution = { ...authority(execute), ...profile, endpointIdentity: hash(profile.baseUrl), id: randomUUID(), executionRevision: "profile-v1" };
    const ports = {
      resolvePreset: vi.fn(async () => { throw new Error("Unexpected preset"); }),
      discoverModels: async () => [{ id: model, contextWindowTokens: profile.contextWindowTokens, maxOutputTokens: profile.maxOutputTokens }]
    };
    const responseFormatCapabilities = createProviderResponseFormatCapabilities({
      now: () => Date.parse("2026-09-20T00:00:00Z"),
      records: [{ version: 2, providerType, endpointIdentity: execution.endpointIdentity, model,
        routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2", operation,
        schemaHash: schema.schemaHash, streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z",
        expiresAt: "2027-09-19T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true, visibleAnswer: true,
        ...(operation === "cast_discovery" ? { castEvidence: true as const } : {}) }]
    });
    const attempts = repository(vi.fn());
    const complete = vi.spyOn(attempts, "complete");
    const executor = createPreparedTextExecutor({ attempts, loadAuthority: async () => execution });
    const dispatch = vi.spyOn(executor, "execute");
    const options = { ports, responseFormatCapabilities, nativePresetPlansEnabled: true, preparedExecutor: executor,
      loadAuthority: async () => execution };
    const prepare = { ownerUserId, execution, ports, responseFormatCapabilities };
    async function suggest(repair = false) {
      const authoring = await prepareDirectAuthoringTextExecution({ ownerUserId, execution, options,
        operationPrompts: { castSuggestion: "Suggest.", castSuggestionRepair: "Repair." } });
      return authoring!.execute({ operation: repair ? "castSuggestionRepair" : "castSuggestion",
        request: { systemPrompt: "Ignored.", input: "A traveler.", ...(repair ? { recoveryInput: "Return the corrected answer." } : {}) } });
    }
    function checkDispatch() {
      const input = dispatch.mock.calls[0]![0];
      const request = execute.mock.calls[0]![0];
      expect(request.responseContract).toEqual(bindFrozenResponseContractInvocationV2({
        frozen: input.frozenResponseContracts!, routeBasis: input.routeBasis, plan: input.plan, invocationKey: input.invocationKey!,
        operation: responseContractOperationV2Schema.parse(input.operation), trustedOperationPrompt: input.trustedOperationPrompt!
      }));
      expect(request.responseContract).toMatchObject({ schemaVersion: schema.version });
      expect(calls).toEqual([{ url: profile.baseUrl + (providerType === "openai" ? "/responses" : "/chat/completions"),
        body: input.preparedRequest!.body }]);
      expect(request.preparedRequest!.payloadHash).toBe(hash(calls[0]!.body));
      expect(ports.resolvePreset).not.toHaveBeenCalled();
    }
    return { prepare, executor, dispatch, complete, suggest, checkDispatch, transport };
  }

  it("keeps the checked contract with each preset candidate after a rejected request", async () => {
    const { sent, reviewPlan } = await runPresetFixture({ fallback: true });
    expect(sent).toHaveLength(2);
    for (const [ordinal, request] of sent.entries()) {
      const candidate = reviewPlan.candidates[ordinal]!;
      const prepared = request.preparedRequest!;
      expect(prepared.payloadHash).toBe(hash(prepared.body));
      expect(JSON.parse(prepared.body)).toMatchObject({ model: candidate.modelId, provider: candidate.providerPolicy });
      expect(request.responseContract).toMatchObject({ version: 2, operation: "continuity_review",
        authority: { kind: "preset_trusted", planHash: reviewPlan.planHash, routeBasisHash: reviewPlan.routeBasisHash } });
    }
  });

  it("rejects a preset credential swap even when the endpoint and revision match", async () => {
    await expect(runPresetFixture({ profileId: "profile-b" })).rejects.toMatchObject({
      code: "response_contract_identity_mismatch"
    });
  });

  it("ignores a reasoning answer even when duplicate keys parse to a valid value", async () => {
    const f = fixture("cast_suggestion", { content: "", reasoning_content: '{"seeds":"PRIVATE","seeds":[]}' });
    try {
      await expect(f.suggest()).rejects.toMatchObject({ cause: { name: "PreparedResponseContractError" } });
      f.checkDispatch();
    } finally { await f.transport.close(); }
  });

  it("refuses a different prompt or provider type before the prepared call", async () => {
    const f = fixture("cast_suggestion", { content: '{"seeds":[]}', reasoning_content: "PRIVATE" });
    try {
      const result = await f.suggest();
      expect(result.content).toBe('{"seeds":[]}');
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      const input = f.dispatch.mock.calls[0]![0];
      const execute = vi.fn();
      const other = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async () => ({
        ...f.prepare.execution, execute, providerType: "openai"
      }) });
      await expect(other.execute({ ...input, trustedOperationPrompt: "Changed." })).rejects.toMatchObject({
        code: "response_contract_identity_mismatch"
      });
      await expect(other.execute(input)).rejects.toMatchObject({ code: "prepared_route_preflight_failed" });
      expect(execute).not.toHaveBeenCalled();
    } finally { await f.transport.close(); }
  });

  it.each([false, true])("rejects blank compatible authoring fields with prepared evidence, repair=%s", async (repair) => {
    const f = fixture("cast_suggestion", { content: JSON.stringify({ seeds: [{ name: " ", role: "Guide", concept: "A traveler." }] }),
      reasoning_content: "PRIVATE" });
    try {
      const error = await f.suggest(repair).catch((error: unknown) => error);
      const input = f.dispatch.mock.calls[0]![0];
      expect(input.logicalReservation).toMatchObject({ operation: repair ? "repair" : "initial" });
      expect(error).toMatchObject({ code: "prepared_route_terminal", cause: { name: "PreparedResponseContractError",
        responseId: "response-a", preparedRequest: { body: input.preparedRequest!.body, payloadHash: input.preparedRequest!.payloadHash },
        cause: { message: expect.stringContaining("breaks a limit") } } });
      expect(JSON.stringify(error)).not.toContain("PRIVATE");
      f.checkDispatch();
    } finally { await f.transport.close(); }
  });

  it("rejects a blank character name before the compatible tracking extractor parses it", async () => {
    const f = fixture("cast_discovery", { content: JSON.stringify({ version: 1, characters: [{ localKey: "a", name: " ",
      aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "A traveler." }], observations: [] }] }) });
    try {
      const scope = { ownerUserId, campaignId: randomUUID() };
      const execution = await prepareCastDiscoveryExecution({ ...f.prepare, factPolicy: "strict" });
      await expect(createCastDiscoveryExtractor({ executor: f.executor }).extract({
        id: randomUUID(), scope, execution, chunkOrdinal: 0, chunkCount: 1, attempt: 1, leaseToken: randomUUID(), output: null,
        source: buildCastDiscoverySource({ scope, turnId: randomUUID(), turnNumber: 1, narrationRevision: 0, timelineRevision: 0, narration: "A traveler." }),
        identities: { revision: 0, characters: [], worldVersionId: randomUUID(), worldCharacters: [] }
      })).rejects.toMatchObject({ diagnostic: "provider_failed" });
      expect(f.complete.mock.calls[0]![2]).toMatchObject({ outcome: "failed", providerResponseId: "response-a" });
      f.checkDispatch();
    } finally { await f.transport.close(); }
  });

  it("rejects a blank compatible image prompt at the text provider boundary", async () => {
    const f = fixture("illustration_prompt_refinement", { content: '{"image_prompt":" "}' });
    try {
      const prepared = await prepareAuthoringResponseContractExecution({ ...f.prepare, operationPrompts: { illustrationPromptRefinement: "Refine." } });
      const adapter = createIllustrationPromptRefinementAdapter({} as DatabasePool, {
        preparedTextExecutor: f.executor, loadTextExecution: vi.fn(), recordProviderHealth: vi.fn(async () => undefined),
        buildRefinementInput: fiction => fiction, parseRefinedIllustration: value => ({ prompt: value })
      });
      await expect(adapter.refinePrompt({ ownerUserId, campaignId: randomUUID(), turnId: null, segmentId: randomUUID(),
        promptJobId: randomUUID(), claimAttempt: 1, leaseOwner: "worker", providerProfileId: f.prepare.execution.id,
        model, systemPrompt: "Ignored.", fictionText: "A traveler.", storyContext: "An empty road.",
        textExecutionPlan: prepared.plans.illustrationPromptRefinement!, textExecutionContract: {
          providerType: f.prepare.execution.providerType, requestConfiguration: {}, routeBasis: prepared.routeBasis,
          frozenResponseContracts: prepared.frozenResponseContracts, trustedOperationPrompt: "Refine."
        } })).rejects.toMatchObject({ cause: { name: "PreparedResponseContractError", cause: { message: expect.stringContaining("breaks a limit") } } });
      f.checkDispatch();
    } finally { await f.transport.close(); }
  });

  describe("a request that sets its own output limit, on a preset that allows 48,000 tokens", () => {
    const models = ["model-a", "model-b"];
    /** The real executor on a preset with two models. The first model is busy, so both bodies are written. */
    function presetFixture(content: string) {
      const sent: { model: string; body: Record<string, unknown> }[] = [];
      const execution = { ...authority(async () => { throw new Error("The profile itself must not send."); }), id: randomUUID(),
        endpointIdentity: hash("endpoint"), executionRevision: "profile-v1", contextWindowTokens: 1_048_576, maxOutputTokens: 48_000,
        textSelection: { kind: "openrouter_preset" as const, slug: "story" } };
      const executor = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async (_owner, _profile, model) => ({
        ...execution, model, execute: async (request: ProviderRequest) => {
          sent.push({ model, body: JSON.parse(request.preparedRequest!.body) });
          if (model === "model-a") throw Object.assign(new Error("Busy"), { providerFailure: captureProviderFailure({
            source: "http_error", httpStatus: 429, headers: null, body: {}, bodyStatus: "parsed", observedAt: new Date(),
            knownProviderNames: [], successfulResponseStarted: false, emittedOutput: false }) });
          return { ...result(), content, returnedModel: model };
        } }) });
      const ports = {
        resolvePreset: async () => ({ slug: "story", name: "Story", versionId: "v1", version: 1, configHash: hash("preset"),
          config: { models }, systemPrompt: "Preset instructions." }),
        discoverModels: async () => models.map((id) => ({ id, contextWindowTokens: 1_048_576, maxOutputTokens: 48_000 }))
      };
      const limits = () => sent.map(({ model, body }) => [model, body.max_tokens ?? body.max_completion_tokens]);
      return { execution, executor, ports, limits };
    }

    it("sends a picture prompt with the limit to each model", async () => {
      const f = presetFixture('{"image_prompt":"An empty road at dusk"}');
      const prepared = await prepareAuthoringResponseContractExecution({ ownerUserId, execution: f.execution, ports: f.ports,
        operationPrompts: { illustrationPromptRefinement: "Refine." } });
      const adapter = createIllustrationPromptRefinementAdapter({} as DatabasePool, {
        preparedTextExecutor: f.executor, loadTextExecution: vi.fn(), recordProviderHealth: vi.fn(async () => undefined),
        buildRefinementInput: fiction => fiction, parseRefinedIllustration: value => ({ prompt: value })
      });
      await expect(adapter.refinePrompt({ ownerUserId, campaignId: randomUUID(), turnId: null, segmentId: randomUUID(),
        promptJobId: randomUUID(), claimAttempt: 1, leaseOwner: "worker", providerProfileId: f.execution.id,
        model: "model-a", systemPrompt: "Ignored.", fictionText: "A traveler.", storyContext: "An empty road.",
        textExecutionPlan: prepared.plans.illustrationPromptRefinement!, textExecutionContract: {
          providerType: "openrouter", requestConfiguration: {}, routeBasis: prepared.routeBasis,
          frozenResponseContracts: prepared.frozenResponseContracts, trustedOperationPrompt: "Refine."
        } })).resolves.toMatchObject({ prompt: '{"image_prompt":"An empty road at dusk"}' });
      expect(f.limits()).toEqual([["model-a", 8_192], ["model-b", 8_192]]);
    });

    it.each([[2_048, 2_048], [undefined, 48_000]])("sends direct authoring that asks for %s with %s to each model", async (maxOutputTokens, expected) => {
      const f = presetFixture('{"seeds":[]}');
      const authoring = await prepareDirectAuthoringTextExecution({ ownerUserId, execution: f.execution,
        operationPrompts: { castSuggestion: "Suggest." }, options: { ports: f.ports, nativePresetPlansEnabled: true,
          preparedExecutor: f.executor, loadAuthority: async () => f.execution } });
      await expect(authoring!.execute({ operation: "castSuggestion", request: { systemPrompt: "Ignored.", input: "A traveler.",
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }) } })).resolves.toMatchObject({ content: '{"seeds":[]}' });
      expect(f.limits()).toEqual([["model-a", expected], ["model-b", expected]]);
    });
  });

  it.each(["openai", "openai_compatible"] as const)("retains %s refusal diagnostics without private output", async (providerType) => {
    const f = fixture("cast_suggestion", providerType === "openai" ? { type: "refusal", refusal: "PRIVATE" }
      : { content: "", reasoning_content: "PRIVATE", refusal: "PRIVATE" }, providerType);
    try {
      const error = await f.suggest().catch((error: unknown) => error);
      expect(error).toMatchObject({ code: "prepared_route_terminal", reason: "refusal", providerResponseId: "response-a",
        cause: { name: "PreparedResponseContractError", diagnosticCode: "provider_refusal", partialContent: "" } });
      expect(JSON.stringify(error)).not.toContain("PRIVATE");
      f.checkDispatch();
    } finally { await f.transport.close(); }
  });

  it.each(["PRIVATE", '{"reasoning":"PRIVATE"}', '{"seeds":[]}'])("rejects reasoning without visible content (%#)", async (reasoning) => {
    const f = fixture("cast_suggestion", { content: "", reasoning_content: reasoning });
    try {
      const outcome = await f.suggest().catch((error: unknown) => error);
      expect(JSON.stringify(outcome)).not.toContain("PRIVATE");
      expect(outcome).toMatchObject({ cause: { name: "PreparedResponseContractError" } });
      f.checkDispatch();
    } finally { await f.transport.close(); }
  });
});

describe("prepared text executor stream durability", () => {
  it("preserves advanced provider routing in the actual prepared transport body", async () => {
    const { prepared } = await runPresetFixture({ providerPolicy: {
      only: ["route-a"], sort: { by: "price", partition: "none" },
      preferred_min_throughput: { p50: 100, p90: 50 }, preferred_max_latency: { p99: 5 },
      max_price: { prompt: "0.000000000000000001", completion: 2, audio: "0.25" }
    } });
    expect(JSON.parse(prepared.body).provider).toEqual({
      only: ["route-a"], sort: { by: "price", partition: "none" }, require_parameters: true,
      preferred_min_throughput: { p50: 100, p90: 50 }, preferred_max_latency: { p99: 5 },
      max_price: { prompt: "0.000000000000000001", completion: 2, audio: "0.25" }
    });
  });

  it("retains rejected HTTP evidence and records no successful response start", async () => {
    const providerFailure = {
      version: 1 as const, source: "http_error" as const, observedAt: "2026-10-03T12:00:00.000Z",
      httpStatus: 429, upstreamStatus: null, reason: "rate_limit" as const, limitSource: "unknown" as const,
      upstreamCode: null, providerName: null, retryAfterMs: 1000, retryAt: "2026-10-03T12:00:01.000Z",
      rateLimit: null, successfulResponseStarted: false, emittedOutput: false, metadataStatus: "absent" as const
    };
    const attempts = repository(vi.fn()); const complete = vi.spyOn(attempts, "complete");
    const start = vi.spyOn(attempts, "recordResponseStart");
    const execute = vi.fn(async (request: ProviderRequest): Promise<ProviderResult> => {
      await request.onResponseHeaders?.({ statusCode: 429, providerResponseId: "rejected" });
      throw Object.assign(new Error("PRIVATE"), { statusCode: 429, responseId: "rejected", providerFailure });
    });
    const executor = createPreparedTextExecutor({ attempts, loadAuthority: async () => authority(execute) });
    const input = executionInput(vi.fn());
    const singleCandidatePlan = { ...input.plan, candidates: input.plan.candidates.slice(0, 1) };
    input.plan = { ...singleCandidatePlan, planHash: textExecutionPlanHash(singleCandidatePlan) };
    const error = await executor.execute(input).catch((error: unknown) => error);
    expect(error).toMatchObject({ attemptId: "attempt-0", providerFailure, providerResponseId: "rejected", physicalAccounting: { attemptCount: 1 } });
    expect(complete.mock.calls[0]?.[2]).toMatchObject({ failureDiagnostic: providerFailure });
    expect(start).not.toHaveBeenCalled(); expect(execute).toHaveBeenCalledTimes(1);
  });

  it("keeps a typed stream failure when reading physical accounting fails", async () => {
    const attempts = repository(vi.fn(), vi.fn(async () => { throw new Error("Accounting is unavailable"); }));
    const complete = vi.spyOn(attempts, "complete");
    const execute = vi.fn(async (request: ProviderRequest) => {
      await request.onResponseHeaders?.({ statusCode: 200, providerResponseId: "gen-stream" });
      throw new PreparedResponseContractError(new Error("Provider SSE error"), request.preparedRequest!, {
        responseId: "gen-stream", openRouterErrorType: "context_length_exceeded"
      });
    });
    const executor = createPreparedTextExecutor({ attempts, loadAuthority: async () => authority(execute) });
    await expect(executor.execute(executionInput(vi.fn()))).rejects.toMatchObject({
      code: "prepared_route_terminal", attemptId: "attempt-0", providerResponseId: "gen-stream",
      openRouterErrorType: "context_length_exceeded", physicalAccounting: null
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[2]).toMatchObject({ outcome: "failed", openRouterErrorType: "context_length_exceeded" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("waits for capacity before reserving or charging a physical attempt", async () => {
    const attempts = repository(vi.fn());
    const reserve = vi.spyOn(attempts, "reserve");
    let available = false;
    const leases = { tryAcquire: vi.fn(async () => available ? "lease" : null), renew: vi.fn(async () => true), release: vi.fn(async () => {}) };
    const capacity = createSharedTextProviderCapacity(leases, 1, 1);
    const dispatch = vi.fn(async () => result());
    const executor = createPreparedTextExecutor({ attempts, capacity,
      loadAuthority: async () => authority((request) => capacity.execute({ timeoutMs: 2000,
        ...(request.abortSignal ? { signal: request.abortSignal } : {}) }, dispatch)) });
    const pending = executor.execute(executionInput(vi.fn()));
    await vi.waitFor(() => expect(leases.tryAcquire).toHaveBeenCalled());
    expect(reserve).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled();
    available = true;
    await pending;
    expect(reserve).toHaveBeenCalledTimes(1); expect(dispatch).toHaveBeenCalledTimes(1);
    expect(leases.release).toHaveBeenCalledTimes(1);
  });
  describe("a request that runs longer than the request timeout", () => {
    afterEach(() => { vi.useRealTimers(); });
    /** A provider that answers after five seconds, under a plan whose request timeout is two, unless it is aborted. */
    function slowProvider() {
      const leases = { tryAcquire: vi.fn(async () => "lease"), renew: vi.fn(async () => true), release: vi.fn(async () => {}) };
      const capacity = createSharedTextProviderCapacity(leases, 1, 1);
      const dispatch = vi.fn((request: ProviderRequest) => new Promise<ProviderResult>((resolve, reject) => {
        setTimeout(() => resolve(result()), 5_000);
        request.abortSignal?.addEventListener("abort", () => reject(request.abortSignal!.reason), { once: true });
      }));
      const executor = createPreparedTextExecutor({ attempts: repository(vi.fn()), capacity,
        loadAuthority: async () => authority((request) => capacity.execute({ timeoutMs: 2_000, streamed: Boolean(request.onChunk),
          ...(request.abortSignal ? { signal: request.abortSignal } : {}) }, () => dispatch(request))) });
      return { executor, leases, dispatch };
    }

    it("completes when it is streamed, holding its capacity lease throughout", async () => {
      vi.useFakeTimers();
      const { executor, leases, dispatch } = slowProvider();
      const pending = executor.execute(executionInput(vi.fn())).then((value) => ({ value }), (error: unknown) => ({ error }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ value: { content: result().content } });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(leases.tryAcquire).toHaveBeenCalledExactlyOnceWith(1, 7_000, null);
      expect(leases.renew.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(leases.release).toHaveBeenCalledTimes(1);
    });

    it("is ended at the timeout when it is not streamed", async () => {
      vi.useFakeTimers();
      const { executor, leases } = slowProvider();
      const { request, ...rest } = executionInput(vi.fn());
      const pending = executor.execute({ ...rest, request: { systemPrompt: request.systemPrompt, input: request.input } })
        .then((value) => ({ value }), (error: unknown) => ({ error }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ error: { reason: "deadline" } });
      expect(leases.renew).not.toHaveBeenCalled();
      expect(leases.release).toHaveBeenCalledTimes(1);
    });
  });
  it("waits in the request's own pool and takes no shared capacity for its dispatch", async () => {
    const leases = { tryAcquire: vi.fn(async () => "lease"), renew: vi.fn(async () => true), release: vi.fn(async () => {}) };
    const capacity = createSharedTextProviderCapacity(leases, 4, 1);
    const dispatch = vi.fn(async () => result());
    const executor = createPreparedTextExecutor({ attempts: repository(vi.fn()), capacity,
      loadAuthority: async () => authority((request) => capacity.execute({ timeoutMs: 2000,
        ...(request.abortSignal ? { signal: request.abortSignal } : {}) }, dispatch)) });
    await executor.execute({ ...executionInput(vi.fn()), capacityPool: { key: "tracking:profile-a", limit: 1 } });
    expect(leases.tryAcquire.mock.calls).toEqual([[1, expect.any(Number), "tracking:profile-a"]]);
    expect(dispatch).toHaveBeenCalledTimes(1); expect(leases.release).toHaveBeenCalledTimes(1);
  });
  it.each([48_000, 8_000])("keeps the frozen review body and effective output limit with a %i route reserve", async (maxOutputTokens) => {
    const routeDraft = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "review" },
      preset: { slug: "review", versionId: "v1", configHash: hash("preset") },
      candidates: [{ modelId: "model-a", providerPolicy: { only: ["route-a"] }, contextWindowTokens: 65_536, maxOutputTokens }],
      presetSystemPrompt: "Review instructions.", parameters: { temperature: 0.2 }, endpointReference: "endpoint-a",
      credentialReference: "profile-a", profileRevision: "profile-v1", authorityRevision: "authority-v1",
      requestTimeoutMs: 2_000, protocolVersion: "text-schema-adapter-v2"
    };
    const routeBasis = { ...routeDraft, routeBasisHash: textExecutionRouteBasisHash({ ...routeDraft, routeBasisHash: hash("basis") }) };
    const invocationKey = "continuity_review:nonstream" as const;
    const operation = "story_continuity_review" as const;
    const policy = {
      version: 2 as const, policy: "required" as const, providerProfileId: "11111111-1111-4111-8111-111111111111",
      admission: { mode: "json_schema" as const, basis: "preset_trusted" as const },
      authority: { kind: "preset_trusted" as const, routeBasisHash: routeBasis.routeBasisHash, selection: routeBasis.selection,
        endpointReference: "endpoint-a", credentialReference: "profile-a", authorityRevision: "authority-v1", profileRevision: "profile-v1" },
      operationClosureVersion: 2 as const, invocationKeys: [invocationKey]
    };
    const schema = getProviderOutputSchemaV2("continuity_review");
    const selected = {
      version: 2 as const, queuedPolicy: policy, selectedAt: "2026-09-22T00:00:00.000Z", capabilityEvidenceHash: hash("capability"),
      contracts: { [invocationKey]: { version: 2 as const, mode: "json_schema" as const, admission: policy.admission,
        operation: "continuity_review" as const, streaming: false, forbidFormatFallback: true as const,
        schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
        authority: { kind: "preset_trusted" as const, routeBasisHash: routeBasis.routeBasisHash } } }
    };
    const frozen = { ...selected, selectionHash: frozenResponseContractsV2SelectionHash(selected) };
    const trustedOperationPrompt = "Check the final story.";
    const reviewPlan = deriveTextExecutionPlan(routeBasis, trustedOperationPrompt);
    const request = { systemPrompt: reviewPlan.prompt, input: "Complete evidence. ".repeat(1_500), budgetOutput: { kind: "continuity_review" as const } };
    const expectedOutputTokens = maxOutputTokens;
    const preparedRequest = serializeCheckedBoundFrozenPresetProviderRequest({
      providerType: "openrouter", baseUrl: "", model: "model-a", contextWindowTokens: 65_536, maxOutputTokens, temperature: 0.2
    }, request, { frozen, routeBasis, plan: reviewPlan, invocationKey, operation, trustedOperationPrompt }, {
      inputLimit: 65_536 - expectedOutputTokens, count: (value) => Math.ceil(value.length / 3), output: request.budgetOutput
    });
    const execute = vi.fn(async (sent: ProviderRequest) => {
      expect(sent.preparedRequest?.body).toBe(preparedRequest.body);
      expect(sent.preparedRequest?.payloadHash).toBe(preparedRequest.payloadHash);
      expect(JSON.parse(sent.preparedRequest!.body).max_tokens).toBe(maxOutputTokens);
      return result();
    });
    const executor = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async () => authority(execute) });
    await expect(executor.execute({ ...executionInput(vi.fn()), plan: reviewPlan, operation, request, preparedRequest,
      routeBasis, frozenResponseContracts: frozen, invocationKey, trustedOperationPrompt
    })).resolves.toMatchObject({ content: "accepted" });
    expect(execute).toHaveBeenCalledOnce();
    expect(routeBasis.candidates[0]!.maxOutputTokens).toBe(maxOutputTokens);

    // A job frozen at a later dialect revision: the executor checks the caller's body in that same revision.
    const revised = { ...request, dialectRevision: 2 as const };
    const revisedPrepared = serializeCheckedBoundFrozenPresetProviderRequest({
      providerType: "openrouter", baseUrl: "", model: "model-a", contextWindowTokens: 65_536, maxOutputTokens, temperature: 0.2
    }, revised, { frozen, routeBasis, plan: reviewPlan, invocationKey, operation, trustedOperationPrompt }, {
      inputLimit: 65_536 - expectedOutputTokens, count: (value) => Math.ceil(value.length / 3), output: request.budgetOutput
    });
    expect(revisedPrepared.body).not.toBe(preparedRequest.body);
    const executeRevised = vi.fn(async (sent: ProviderRequest) => {
      expect(sent.preparedRequest?.body).toBe(revisedPrepared.body);
      expect(JSON.parse(sent.preparedRequest!.body)).toMatchObject({ max_completion_tokens: maxOutputTokens });
      return result();
    });
    const revisedExecutor = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async () => authority(executeRevised) });
    await expect(revisedExecutor.execute({ ...executionInput(vi.fn()), plan: reviewPlan, operation, request: revised, preparedRequest: revisedPrepared,
      routeBasis, frozenResponseContracts: frozen, invocationKey, trustedOperationPrompt
    })).resolves.toMatchObject({ content: "accepted" });
    expect(executeRevised).toHaveBeenCalledOnce();

    // A job that also froze a cache marker model: a bound preset carries no marker, so both sides write the same body.
    const marked = { ...request, dialectRevision: 4 as const, cacheMarkerModel: "model-a" };
    const markedPrepared = serializeCheckedBoundFrozenPresetProviderRequest({
      providerType: "openrouter", baseUrl: "", model: "model-a", contextWindowTokens: 65_536, maxOutputTokens, temperature: 0.2,
      cacheMarkerModel: "model-a"
    }, marked, { frozen, routeBasis, plan: reviewPlan, invocationKey, operation, trustedOperationPrompt }, {
      inputLimit: 65_536 - expectedOutputTokens, count: (value) => Math.ceil(value.length / 3), output: request.budgetOutput
    });
    expect(markedPrepared.body).not.toContain("cache_control");
    const executeMarked = vi.fn(async (sent: ProviderRequest) => {
      expect(sent.preparedRequest?.body).toBe(markedPrepared.body);
      return result();
    });
    const markedExecutor = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async () => authority(executeMarked) });
    await expect(markedExecutor.execute({ ...executionInput(vi.fn()), plan: reviewPlan, operation, request: marked, preparedRequest: markedPrepared,
      routeBasis, frozenResponseContracts: frozen, invocationKey, trustedOperationPrompt
    })).resolves.toMatchObject({ content: "accepted" });
    expect(executeMarked).toHaveBeenCalledOnce();

    const oversizedRequest = { ...request, input: "Complete evidence. ".repeat(20_000) };
    await expect(executor.execute({ ...executionInput(vi.fn()), plan: reviewPlan, operation, request: oversizedRequest,
      preparedRequest, routeBasis, frozenResponseContracts: frozen, invocationKey, trustedOperationPrompt
    })).rejects.toMatchObject({ code: "context_budget_exceeded" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([false, true])("dispatches Story JSON Schema through the preset, including recovery=%s", async (recovery) => {
    const maxOutputTokens = 8_000;
    const routeDraft = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "review" },
      preset: { slug: "review", versionId: "v1", configHash: hash("preset") },
      candidates: [{ modelId: "@preset/review", providerPolicy: {}, contextWindowTokens: 65_536, maxOutputTokens }],
      presetSystemPrompt: "Review instructions.", parameters: { temperature: 0.2 }, endpointReference: "endpoint-a",
      credentialReference: "profile-a", profileRevision: "profile-v1", authorityRevision: "authority-v1",
      requestTimeoutMs: 2_000, protocolVersion: "text-schema-adapter-v2"
    };
    const routeBasis = { ...routeDraft, routeBasisHash: textExecutionRouteBasisHash({ ...routeDraft, routeBasisHash: hash("basis") }) };
    const invocationKey = "story:stream" as const;
    const operation = "story_generation" as const;
    const policy = {
      version: 2 as const, policy: "required" as const, providerProfileId: "11111111-1111-4111-8111-111111111111",
      admission: { mode: "json_schema" as const, basis: "preset_trusted" as const },
      authority: { kind: "preset_trusted" as const, routeBasisHash: routeBasis.routeBasisHash, selection: routeBasis.selection,
        endpointReference: "endpoint-a", credentialReference: "profile-a", authorityRevision: "authority-v1", profileRevision: "profile-v1" },
      operationClosureVersion: 2 as const, invocationKeys: [invocationKey]
    };
    const schema = getProviderOutputSchemaV2("story");
    const selected = {
      version: 2 as const, queuedPolicy: policy, selectedAt: "2026-09-22T00:00:00.000Z", capabilityEvidenceHash: hash("capability"),
      contracts: { [invocationKey]: { version: 2 as const, mode: "json_schema" as const, admission: policy.admission,
        operation: "story" as const, streaming: true, forbidFormatFallback: true as const,
        schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
        authority: { kind: "preset_trusted" as const, routeBasisHash: routeBasis.routeBasisHash } } }
    };
    const frozen = { ...selected, selectionHash: frozenResponseContractsV2SelectionHash(selected) };
    const trustedOperationPrompt = "Check the final story.";
    const reviewPlan = deriveTextExecutionPlan(routeBasis, trustedOperationPrompt);
    // A campaign turn carries its prompt cache key; the executor's rebuilt body must still match the reserved one.
    const request = { systemPrompt: reviewPlan.prompt, input: "A visitor asks to enter.", onChunk: vi.fn(),
      ...(recovery ? { recoveryInput: "Return a complete valid replacement." } : {}), budgetOutput: { kind: "story_append" as const },
      promptCacheKey: "b".repeat(64) };
    const expectedOutputTokens = Math.min(maxOutputTokens, 16_384);
    const preparedRequest = serializeCheckedBoundFrozenPresetProviderRequest({
      providerType: "openrouter", baseUrl: "", model: "@preset/review", contextWindowTokens: 65_536, maxOutputTokens, temperature: 0.2
    }, request, { frozen, routeBasis, plan: reviewPlan, invocationKey, operation, trustedOperationPrompt }, {
      inputLimit: 65_536 - expectedOutputTokens, count: (value) => Math.ceil(value.length / 3), output: request.budgetOutput
    });
    const execute = vi.fn(async (sent: ProviderRequest) => {
      expect(sent.preparedRequest?.body).toBe(preparedRequest.body);
      expect(sent.preparedRequest?.payloadHash).toBe(preparedRequest.payloadHash);
      expect(JSON.parse(sent.preparedRequest!.body).max_tokens).toBe(expectedOutputTokens);
      const body = JSON.parse(sent.preparedRequest!.body);
      expect(sent.responseContract).toMatchObject({ operation: "story", streaming: true,
        authority: { kind: "preset_trusted", routeBasisHash: routeBasis.routeBasisHash, planHash: reviewPlan.planHash } });
      expect(body.model).toBe("@preset/review");
      expect(body.response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
      expect(body).not.toHaveProperty("provider");
      expect(body).not.toHaveProperty("models");
      return { ...result(), returnedModel: "fallback-model", returnedProviderRoute: "remote-route" };
    });
    const attempts = repository(vi.fn());
    const complete = vi.spyOn(attempts, "complete");
    const loadAuthority = vi.fn(async () => authority(execute));
    const executor = createPreparedTextExecutor({ attempts, loadAuthority });
    await expect(executor.execute({ ...executionInput(vi.fn()), plan: reviewPlan, operation, request, preparedRequest,
      routeBasis, frozenResponseContracts: frozen, invocationKey, trustedOperationPrompt
    })).resolves.toMatchObject({ content: "accepted" });
    expect(execute).toHaveBeenCalledOnce();
    expect(loadAuthority).toHaveBeenCalledWith(expect.any(String), "profile-a", "@preset/review");
    expect(complete).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({
      returnedModel: "fallback-model", returnedProviderRoute: "remote-route", outcome: "succeeded"
    }));
    expect(routeBasis.candidates[0]!.maxOutputTokens).toBe(maxOutputTokens);
  });

  it("disables the provider response cache for a bypassed dispatch without changing the body", async () => {
    const cached = await runPresetFixture({ responseCache: { enabled: true } });
    const bypassed = await runPresetFixture({ responseCache: { enabled: true }, bypassResponseCache: true });
    expect(cached.prepared.responseCache).toEqual({ enabled: true });
    expect(bypassed.prepared.responseCache).toEqual({ enabled: false });
    expect(bypassed.prepared.body).toBe(cached.prepared.body);
    expect(bypassed.prepared.payloadHash).toBe(cached.prepared.payloadHash);
  });

  it("forwards the OpenRouter session and the prompt cache key without changing the reserved body", async () => {
    const execute = vi.fn(async (_request: ProviderRequest) => result());
    const executor = createPreparedTextExecutor({ attempts: repository(vi.fn()), loadAuthority: async () => authority(execute) });
    const input = executionInput(vi.fn());
    // An OpenAI turn's reserved body already holds the campaign's key; the executor sends it as reserved.
    const body = JSON.stringify({ model: "model-a", prompt_cache_key: "b".repeat(64) });
    const preparedRequest = { ...input.preparedRequest, body, payloadHash: hash(body) };
    await executor.execute({ ...input, preparedRequest,
      request: { ...input.request, sessionKey: "a".repeat(64), promptCacheKey: "b".repeat(64) } });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![0]).not.toHaveProperty("responseContract");
    expect(execute.mock.calls[0]![0]).toMatchObject({
      sessionKey: "a".repeat(64),
      promptCacheKey: "b".repeat(64),
      preparedRequest: { body, payloadHash: hash(body) }
    });
  });

  it("waits for durable output evidence before exposing a provider chunk", async () => {
    let release!: (value: PhysicalAttemptRecord) => void;
    const persisted = new Promise<PhysicalAttemptRecord>((resolve) => { release = resolve; });
    const recordOutput = vi.fn(() => persisted);
    const externalChunk = vi.fn();
    const provider = authority(async (request) => {
      expect(request.responseFormatFallback).toBe("forbid");
      await request.onChunk?.("delta", "accumulated");
      return result();
    });
    const executor = createPreparedTextExecutor({ attempts: repository(recordOutput), loadAuthority: async () => provider });

    const pending = executor.execute(executionInput(externalChunk));
    await vi.waitFor(() => expect(recordOutput).toHaveBeenCalledOnce());
    expect(externalChunk).not.toHaveBeenCalled();
    release({} as PhysicalAttemptRecord);
    await expect(pending).resolves.toMatchObject({ content: "accepted", physicalAttemptId: "attempt-0",
      physicalAccounting: { attemptCount: 1, completedCount: 1 } });
    expect(externalChunk).toHaveBeenCalledWith("delta", "accumulated");
  });

  it("contains output-persistence rejection before chunk emission and route advancement", async () => {
    const recordOutput = vi.fn(async () => { throw new Error("lease write rejected"); });
    const externalChunk = vi.fn();
    const execute = vi.fn(async (request: ProviderRequest) => {
      await request.onChunk?.("delta", "accumulated");
      return result();
    });
    const loadAuthority = vi.fn(async () => authority(execute));
    const executor = createPreparedTextExecutor({ attempts: repository(recordOutput), loadAuthority });

    await expect(executor.execute(executionInput(externalChunk))).rejects.toMatchObject({
      name: "PreparedRouteTerminalError", reason: "unknown", attemptId: "attempt-0",
      physicalAccounting: { attemptCount: 1, completedCount: 1 }
    });
    expect(externalChunk).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
    expect(loadAuthority).toHaveBeenCalledOnce();
  });

  it("keeps successful content when a post-completion accounting read fails and never resends on replay", async () => {
    const execute = vi.fn(async () => result());
    const attempts = repository(vi.fn(), vi.fn(async () => { throw new Error("accounting read unavailable"); }));
    const complete = vi.spyOn(attempts, "complete");
    const executor = createPreparedTextExecutor({ attempts, loadAuthority: async () => authority(execute) });
    const observeResult = vi.fn();
    const input = { ...executionInput(vi.fn()), observeResult };

    await expect(executor.execute(input)).resolves.toMatchObject({ content: "accepted", physicalAttemptId: "attempt-0" });
    expect(execute).toHaveBeenCalledOnce();
    await expect(executor.execute(input)).rejects.toMatchObject({ code: "prepared_route_unknown_outcome" });
    expect(execute).toHaveBeenCalledOnce();
    expect(observeResult).toHaveBeenCalledExactlyOnceWith({
      physicalAttemptId: "attempt-0", providerResponseId: "response-a"
    });
    expect(observeResult.mock.invocationCallOrder[0]).toBeLessThan(complete.mock.invocationCallOrder[0]!);
  });

  it("forwards physical finalization evidence for the returned provider invocation", async () => {
    const execute = vi.fn(async () => result());
    const attempts = repository(vi.fn());
    const failure = Object.assign(new Error("test checkpoint write rejected"), { code: "40001" });
    vi.spyOn(attempts, "complete").mockRejectedValueOnce(failure);
    const observeFinalizationFailure = vi.fn();
    const executor = createPreparedTextExecutor({ attempts, loadAuthority: async () => authority(execute) });

    await expect(executor.execute({ ...executionInput(vi.fn()), observeFinalizationFailure })).rejects.toMatchObject({
      code: "prepared_route_terminal", attemptId: "attempt-0"
    });
    expect(observeFinalizationFailure).toHaveBeenCalledExactlyOnceWith({
      phase: "provider_attempt_finalization", physicalAttemptId: "attempt-0", providerResponseId: "response-a"
    }, failure);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("keeps a prepared illustration schema request intact after a response-format rejection", async () => {
    const sentBodies: string[] = [];
    const completions: unknown[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(String(init?.body));
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ error: { code: "response_format_unsupported", message: "response_format unsupported" } }), {
          status: 400
        });
      }
      return new Response(JSON.stringify({
        id: "must-not-accept", model: "model-a", provider: "route-a",
        choices: [{ message: { content: '{"image_prompt":"must not accept"}' }, finish_reason: "stop" }], usage: {}
      }), { status: 200 });
    });
    const transport = createProviderTransport({
      fetcher: fetcher as typeof fetch,
      dispatcherFactory: () => ({ close: async () => undefined, destroy: () => undefined }) as never,
      policy: {
        async approve(url) {
          return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname };
        }
      }
    });
    const originalBody = JSON.stringify({
      model: "model-a",
      messages: [{ role: "system", content: "Frozen illustration instructions." }, { role: "user", content: "Refine the image prompt." }],
      response_format: { type: "json_schema", json_schema: { name: "infinite_quest_illustration_prompt_refinement_v1", strict: true, schema: { type: "object" } } },
      provider: { only: ["route-a"], require_parameters: true }
    });
    const attempts = repository(vi.fn());
    const complete = attempts.complete;
    const trackedAttempts: PhysicalAttemptRepository = {
      ...attempts,
      complete: async (reservation, attemptId, completion) => {
        completions.push(completion);
        return complete(reservation, attemptId, completion);
      }
    };
    const provider = authority((request) => callTextProvider({
      providerType: "openrouter", baseUrl: "https://openrouter.example.test/api/v1", model: "model-a",
      contextWindowTokens: 8_000, maxOutputTokens: 1_000, temperature: 0.2
    }, request, transport));
    const executor = createPreparedTextExecutor({ attempts: trackedAttempts, loadAuthority: async () => provider });
    const input = {
      ...executionInput(vi.fn()),
      preparedRequest: { body: originalBody, payloadHash: hash(originalBody), operation: "story generation" as const, budgetAudit: null }
    };

    await expect(executor.execute(input)).rejects.toMatchObject({ name: "PreparedRouteTerminalError", attemptId: "attempt-0" });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(sentBodies[0]!)).toEqual(JSON.parse(originalBody));
    expect(completions).toEqual([expect.objectContaining({ outcome: "failed" })]);
  });
});

describe("OpenAI served model evidence", () => {
  const model = "gpt-4.1";
  const official = "https://api.openai.com/v1";
  const gateway = "https://gateway.test/v1";
  const cases = [
    [official, model, true],
    [official, "gpt-4.1-2025-04-14", true],
    [official, "gpt-4.1-mini", false],
    [official, "gpt-4.1-mini-2025-04-14", false],
    [official, "gpt-4.1-2099-01-01", false],
    [official, "gpt-4.1-gateway", false],
    [official, undefined, false],
    [gateway, model, true],
    [gateway, "gpt-4.1-2025-04-14", false]
  ] as const;

  for (const providerType of ["openai", "openai_compatible"] as const) {
    it.each(cases)(providerType + " at %s serving %s checks both delivery modes against the frozen request", async (baseUrl, returned, matches) => {
      const native = providerType === "openai";
      const endpointIdentity = hash(baseUrl);
      const frozen = new Map<boolean, string>();
      const sent: string[] = [];
      let phase: "whole" | "stream" | "replay" = "whole";
      const transport = createProviderTransport({
        policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } },
        fetcher: async (url, init) => {
          if (String(url).endsWith("/models")) return Response.json({ data: [{ id: model }] });
          const raw = String(init?.body);
          const body = JSON.parse(raw);
          const schema = native ? body.text : body.response_format?.type === "json_schema";
          if (phase === "replay") sent.push(raw);
          else if (schema && phase === "stream") frozen.set(Boolean(body.stream), raw);
          const passWhole = phase === "stream" && !matches && !body.stream;
          const served = schema && !passWhole ? returned : model;
          const prompt = native ? body.input.at(-1).content : body.messages.at(-1).content;
          const text = schema ? prompt.slice(prompt.indexOf(": ") + 2) : "{}";
          const headers = { "content-type": "text/event-stream" };
          const event = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
          if (native) {
            const response = { id: "resp_1", status: "completed", model: served,
              usage: { input_tokens: 12, output_tokens: 5, input_tokens_details: { cached_tokens: schema ? 0 : 1 } },
              output: [{ id: "msg_1", type: "message", content: [{ type: "output_text", text }] }] };
            // A sibling in the opening event cannot be hidden by a closing event that echoes the request.
            if (!body.stream) return Response.json(response);
            const intermediate = served === "gpt-4.1-mini-2025-04-14" ? "response.in_progress"
              : served === "gpt-4.1-gateway" ? "response.queued" : null;
            const closing = intermediate || served === "gpt-4.1-mini" ? { ...response, model } : response;
            return new Response(event({ type: "response.created", response: { id: response.id, model: intermediate ? model : served } })
              + (intermediate ? event({ type: intermediate, response: { id: response.id, model: served } }) : "")
              + event({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text })
              + event({ type: "response.completed", response: closing }), { headers });
          }
          const chat = { id: "chat_1", model: served, usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } };
          // The first Chat chunk may echo the request before another identifies the sibling.
          const first = served === "gpt-4.1-mini" ? event({ id: chat.id, model, choices: [{ delta: { role: "assistant" } }] }) : "";
          return body.stream ? new Response(first + event({ ...chat, choices: [{ delta: { content: text }, finish_reason: "stop" }] })
            + "data: [DONE]\n\n", { headers }) : Response.json({ ...chat, choices: [{ message: { content: text }, finish_reason: "stop" }] });
        }
      });
      try {
        const smoke = { baseUrl, model, transport, profileStreaming: true, operations: ["story"] as const };
        const probe = () => native
          ? runOpenAiSmoke({ ...smoke, apiKey: "test-key", promptCacheKey: "a".repeat(64) })
          : runEndpointSmoke({ ...smoke, providerType: "openai_compatible" });
        const detail = "returned model " + (returned ?? "null");
        if (!matches) {
          const rejected = await probe();
          expect(rejected.records).toEqual([]);
          expect(rejected.steps).toContainEqual(expect.objectContaining({ streaming: false, status: "failed", detail: expect.stringContaining(detail) }));
        }
        // A failed whole probe can end a schema check early. Let it pass so the stream is tested independently.
        phase = "stream";
        const report = await probe();
        if (matches) expect(report.records.map(record => [record.model, record.streaming])).toEqual([[model, false], [model, true]]);
        else expect(report.records.filter(record => record.streaming)).toEqual([]);
        expect(report.steps.at(-1)).toMatchObject({ streaming: true, status: matches ? "passed" : "failed" });
        if (returned !== model) expect(report.steps.at(-1)?.detail).toContain(detail);
        expect(frozen.size).toBe(2);
        phase = "replay";
        for (const [streaming, body] of frozen) {
          const attempts = repository(vi.fn(async () => ({} as PhysicalAttemptRecord)));
          const complete = vi.spyOn(attempts, "complete");
          const executor = createPreparedTextExecutor({ attempts, loadAuthority: async () => ({
            ...authority(request => callTextProvider({
              providerType, baseUrl, model, contextWindowTokens: 32_768, maxOutputTokens: 4_096, temperature: 0,
              configuration: { modelPrices: { [model]: { input: "0.01", output: "0.02" } } }
            }, request, transport)), model, providerType, endpointIdentity
          }) });
          const input = executionInput(vi.fn());
          const draft = { ...input.plan, selection: { kind: "model" as const, modelId: model }, endpointReference: endpointIdentity,
            candidates: [{ ...input.plan.candidates[0]!, modelId: model }] };
          const call = executor.execute({ ...input, plan: { ...draft, planHash: textExecutionPlanHash(draft) },
            request: { systemPrompt: "System.", input: "Act.", ...(streaming ? { onChunk: vi.fn() } : {}) },
            preparedRequest: { ...input.preparedRequest, body, payloadHash: hash(body) } });
          if (matches) await expect(call).resolves.toMatchObject({ returnedModel: returned, modelInstanceId: returned });
          else await expect(call).rejects.toMatchObject({ reason: "invalid_identity", returnedModel: returned ?? null });
          expect(complete.mock.calls[0]?.[2]).toMatchObject({
            outcome: matches ? "succeeded" : "failed", returnedModel: returned ?? null,
            usage: { inputTokens: 12, outputTokens: 5 },
            reportedCost: native && matches ? { amount: "0.22", currency: "USD" } : null
          });
        }
        expect(sent).toEqual([...frozen.values()]);
      } finally { await transport.close(); }
    });
  }
});
