import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeAuthoringWorkerApplication } from "../../services/runtime/src/authoring-composition.js";
import { auxiliaryProfileId, withAuxiliaryText, type AuxiliaryMock } from "../helpers/auxiliary-text.js";
import { authoringHash, authoringResult, authoringRuntimeFixture, deferred } from "../helpers/authoring-runtime.js";
import fixture from "../fixtures/authoring/reliability.json" with { type: "json" };
import { ProviderHttpError } from "../../packages/story-engine/src/providers.js";
import { SourceExtractionSplitNeededError } from "../../services/runtime/src/source-authoring-adapter.js";
import { SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION } from "../../packages/domain/src/authoring-prompts.js";
import { authoringExecutionSnapshotSchema, type AuthoringSubmit } from "../../packages/contracts/src/authoring.js";
import { logger } from "../../packages/logger/src/index.js";
import { OpenRouterPresetError } from "../../packages/story-engine/src/openrouter-presets.js";

afterEach(() => vi.useRealTimers());

describe("runtime authoring worker composition", () => {
  function actualRuntime(execute = vi.fn(async () => authoringResult(JSON.stringify(fixture.character)))) {
    const runtime = authoringRuntimeFixture(execute);
    const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
    const loaded = { input: runtime.input, snapshot: runtime.snapshot, stageKey: "character:hero", parentOutputs: [] };
    const repository = { claim: vi.fn(async () => claim), loadClaim: vi.fn(async (_claim: typeof claim) => loaded), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(async () => true), fail: vi.fn(async () => true) };
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const application = createRuntimeAuthoringWorkerApplication({ repository: repository as never, providers: runtime.providers, signal: controller.signal, sha256: authoringHash });
    return { ...runtime, claim, loaded, repository, controller, removed, application, execute };
  }

  it.each(["abort", "heartbeat false", "heartbeat error"])("blocks a paid request when %s occurs during the final awaited claim read", async (stop) => {
    vi.useFakeTimers();
    const runtime = actualRuntime();
    const reading = deferred<void>();
    const release = deferred<typeof runtime.loaded>();
    runtime.repository.loadClaim.mockResolvedValueOnce(runtime.loaded).mockResolvedValueOnce(runtime.loaded).mockImplementationOnce(() => { reading.resolve(); return release.promise; });
    const running = runtime.application.runNext({ workerId: "worker", leaseSeconds: 3 });
    await reading.promise;
    if (stop === "abort") runtime.controller.abort();
    else {
      if (stop === "heartbeat false") runtime.repository.heartbeat.mockResolvedValue(false);
      else runtime.repository.heartbeat.mockRejectedValue(new Error("heartbeat unavailable"));
      await vi.advanceTimersByTimeAsync(1000);
    }
    release.resolve(runtime.loaded);
    await expect(running).resolves.toBe(false);
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(runtime.repository.checkpoint).not.toHaveBeenCalled();
    expect(runtime.repository.fail).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(runtime.removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it.each(["repair", "backoff", "acceptance"])("prevents subsequent provider work and checkpoint after heartbeat loss during %s", async (boundary) => {
    vi.useFakeTimers();
    const started = deferred<void>();
    const release = deferred<void>();
    const execute = vi.fn(async () => {
      started.resolve();
      if (boundary === "backoff") throw new ProviderHttpError(429, 2000, "synthetic rate limit");
      await release.promise;
      return authoringResult(boundary === "repair" ? fixture.malformed : JSON.stringify(fixture.character));
    });
    const runtime = actualRuntime(execute);
    runtime.repository.heartbeat.mockRejectedValue(new Error("unavailable"));
    const running = runtime.application.runNext({ workerId: "worker", leaseSeconds: 3 });
    await started.promise;
    await vi.advanceTimersByTimeAsync(1000);
    // The database read still reports the lease current; local loss must win.
    expect(await runtime.repository.loadClaim(runtime.claim)).toEqual(runtime.loaded);
    release.resolve();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(running).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(runtime.repository.checkpoint).not.toHaveBeenCalled();
    expect(runtime.repository.fail).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses each run's lease duration and never overlaps heartbeat transactions", async () => {
    vi.useFakeTimers();
    const release = deferred<void>();
    const started = deferred<void>();
    const runtime = actualRuntime(vi.fn(async () => { started.resolve(); await release.promise; return authoringResult(JSON.stringify(fixture.character)); }));
    const heartbeat = deferred<boolean>();
    runtime.repository.heartbeat.mockImplementationOnce(() => heartbeat.promise);
    const running = runtime.application.runNext({ workerId: "worker", leaseSeconds: 6 });
    await started.promise;
    await vi.advanceTimersByTimeAsync(1999);
    expect(runtime.repository.heartbeat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.repository.heartbeat).toHaveBeenCalledWith(runtime.claim, 6);
    await vi.advanceTimersByTimeAsync(10000);
    expect(runtime.repository.heartbeat).toHaveBeenCalledTimes(1);
    heartbeat.resolve(true);
    await vi.advanceTimersByTimeAsync(1999);
    expect(runtime.repository.heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.repository.heartbeat).toHaveBeenCalledTimes(2);
    release.resolve();
    await expect(running).resolves.toBe(true);
    runtime.repository.heartbeat.mockClear();
    const secondRelease = deferred<void>();
    const secondStarted = deferred<void>();
    runtime.execute.mockImplementationOnce(async () => { secondStarted.resolve(); await secondRelease.promise; return authoringResult(JSON.stringify(fixture.character)); });
    const second = runtime.application.runNext({ workerId: "worker", leaseSeconds: 3 });
    await secondStarted.promise;
    await vi.advanceTimersByTimeAsync(999);
    expect(runtime.repository.heartbeat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.repository.heartbeat).toHaveBeenCalledWith(runtime.claim, 3);
    secondRelease.resolve();
    await expect(second).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans timer and listener after provider failure and ignores a heartbeat completing after execution", async () => {
    vi.useFakeTimers();
    const started = deferred<void>();
    const release = deferred<void>();
    const heartbeat = deferred<boolean>();
    const runtime = actualRuntime(vi.fn(async () => {
      started.resolve();
      await release.promise;
      throw new ProviderHttpError(400, null, "synthetic rejection");
    }));
    runtime.repository.heartbeat.mockImplementationOnce(() => heartbeat.promise);
    const running = runtime.application.runNext({ workerId: "worker", leaseSeconds: 3 });
    await started.promise;
    await vi.advanceTimersByTimeAsync(1000);
    release.resolve();
    await expect(running).resolves.toBe(false);
    expect(runtime.repository.fail).toHaveBeenCalledWith(runtime.claim, expect.objectContaining({ code: "authoring_provider_rejected" }));
    expect(runtime.removed).toHaveBeenCalledWith("abort", expect.any(Function));
    heartbeat.resolve(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(runtime.repository.heartbeat).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("pins the first resolved default provider, effective prompts, and canonical protocols", async () => {
    const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
    const snapshot = { providerProfileId: "text-profile", model: "model-a", configurationHash: "a".repeat(64), contextWindowTokens: 8192, maxOutputTokens: 1024, requestTimeoutMs: 5000, prompts: {}, protocols: {} };
    const repository = {
      claim: vi.fn(async () => claim), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(async () => true), fail: vi.fn(async () => true),
      loadClaim: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ input: { kind: "world_concept", prompt: "prompt" }, snapshot, stageKey: "world", parentOutputs: [] }),
      readClaimInput: vi.fn(async () => ({ kind: "world_concept", prompt: "prompt" })), initializeExecutionSnapshot: vi.fn(async () => snapshot)
    };
    const execution = { text: vi.fn(async () => ({ id: "text-profile", model: "model-a", contextWindowTokens: 8192, maxOutputTokens: 1024, requestTimeoutMs: 5000, temperature: 0.7, configuration: {}, execute: vi.fn() })) };
    const providers = {
      resolution: { resolveDirect: vi.fn(async () => ({ status: "resolved", providerProfileId: "text-profile", model: "model-a" })) },
      execution,
      prompts: { loadWorldGenerationPromptSnapshot: vi.fn(async () => ({ snapshot: { world_generation: { content: "effective world" }, world_generation_recovery: { content: "repair" }, world_character_generation: { content: "character" }, world_character_generation_recovery: { content: "character repair" }, character_generation: { content: "standalone" } } })) },
      promptTools: { content: (snapshot: any, key: string) => snapshot[key]?.content ?? "" }
    };
    const application = createRuntimeAuthoringWorkerApplication({ repository: repository as never, providers: providers as never, sha256: () => "a".repeat(64), dispatch: vi.fn(async () => null as never) });

    await application.runNext({ workerId: "worker", leaseSeconds: 30 });
    expect(providers.resolution.resolveDirect).toHaveBeenCalledWith({ ownerUserId: "owner", providerRole: "text" });
    expect(providers.prompts.loadWorldGenerationPromptSnapshot).toHaveBeenCalledWith({ ownerUserId: "owner", worldId: "job" });
    expect(repository.initializeExecutionSnapshot).toHaveBeenCalledWith(claim, expect.objectContaining({
      providerProfileId: "text-profile",
      model: "model-a",
      prompts: expect.objectContaining({ world_generation: "effective world", character_generation: "standalone" }),
      protocols: expect.objectContaining({ world: expect.any(String), character: expect.any(String) })
    }));
  });

  describe("with an Auxiliary model (issue 487)", () => {
    const world = { kind: "world_concept", idempotencyKey: "key", target: { kind: "new_world" }, prompt: "A haunted coast." } as AuthoringSubmit;
    const source = { kind: "story_source", idempotencyKey: "key", target: { kind: "new_world" }, name: "chapter.txt", text: "A chapter.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "" } as AuthoringSubmit;
    /** What the first worker stores for a new job. `native` prepares the routes of both models. */
    async function frozen(auxiliary: AuxiliaryMock | null, input?: AuthoringSubmit, native?: { discoverModels(profileId: string): object[] }) {
      const runtime = authoringRuntimeFixture(vi.fn(), () => auxiliary), stored: unknown[] = [], chosen = vi.spyOn(runtime.providers, "resolveAuxiliaryText");
      const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
      const repository = { claim: vi.fn(async () => claim), loadClaim: vi.fn(async () => null), readClaimInput: vi.fn(async () => input ?? runtime.input), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(), fail: vi.fn(async () => true),
        initializeExecutionSnapshot: vi.fn(async (_claim: unknown, snapshot: unknown) => { stored.push(snapshot); return null; }) };
      const providers = { ...runtime.providers, inventory: { listModels: async () => ({ models: [] }) }, ...(native ? { authoringTextPlans: { nativePresetPlansEnabled: true, preparedExecutor: { execute: vi.fn() }, loadAuthority: vi.fn(), ports: {
        resolvePreset: async ({ slug }: { slug: string }) => ({ slug, name: "Authoring", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { models: [slug] }, systemPrompt: "Preset." }),
        discoverModels: async ({ providerProfileId }: { providerProfileId: string }) => native.discoverModels(providerProfileId) } } } : {}) };
      if (native) Object.assign(runtime.provider, nativeRoute("pinned-model"));
      await createRuntimeAuthoringWorkerApplication({ repository: repository as never, providers: providers as never, sha256: authoringHash, nativePresetPlansEnabled: native !== undefined, dispatch: vi.fn() })
        .runNext({ workerId: "worker", leaseSeconds: 30 });
      expect(stored).toHaveLength(1); return { snapshot: stored[0] as any, chosen };
    }
    const nativeRoute = (slug: string) => ({ providerType: "openrouter" as const, executionRevision: "execution", authorityRevision: "authority", textSelection: { kind: "openrouter_preset" as const, slug } });
    const auxiliary = { execute: vi.fn(), name: "Auxiliary", providerType: "lmstudio" as const, model: "auxiliary-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048, temperature: 0.2, requestTimeoutMs: 10_000, endpointIdentity: "auxiliary-endpoint", configuration: {} };

    it("stores both models with a character job, and the story part as it always was", async () => {
      const alone = await frozen(null), both = await frozen(auxiliary), { auxiliary: added, ...story } = both.snapshot;
      expect(alone.snapshot).not.toHaveProperty("auxiliary"); expect(JSON.stringify(story)).toBe(JSON.stringify(alone.snapshot));
      expect(added).toEqual({ source: "default_auxiliary", snapshot: { ...alone.snapshot, providerProfileId: auxiliaryProfileId, model: "auxiliary-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048, requestTimeoutMs: 10_000, configurationHash: expect.not.stringMatching(alone.snapshot.configurationHash) } });
      expect(both.chosen.mock.calls).toEqual([[{ ownerUserId: "owner" }]]);
      for (const { snapshot } of [alone, both]) expect(JSON.stringify(authoringExecutionSnapshotSchema.parse(snapshot))).toBe(JSON.stringify(snapshot));
      // A stored part of another shape is not read as a job without an Auxiliary model.
      for (const wrong of [{}, { ...added, source: "story" }, { ...added, snapshot: both.snapshot }]) expect(authoringExecutionSnapshotSchema.safeParse({ ...both.snapshot, auxiliary: wrong }).success).toBe(false);
    });

    it.each([["world", world], ["story", source]])("leaves a whole %s, with its characters, to the story model", async (_name, input) => {
      const { snapshot, chosen } = await frozen(auxiliary, input);
      expect(chosen).not.toHaveBeenCalled(); expect(snapshot).not.toHaveProperty("auxiliary"); expect(snapshot.model).toBe("pinned-model");
    });

    it("prepares the route of each model, and uses the story model alone when the other cannot be prepared", async () => {
      vi.useFakeTimers({ toFake: ["Date"] }); // A route stores when it was prepared.
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never), models = (id: string) => [{ id, contextWindowTokens: 32_768, maxOutputTokens: 4_096 }];
      const discoverModels = (profileId: string) => models(profileId === auxiliaryProfileId ? "auxiliary-model" : "pinned-model");
      const native = { ...auxiliary, ...nativeRoute("auxiliary-model") };
      const alone = await frozen(null, undefined, { discoverModels }), { snapshot } = await frozen(native, undefined, { discoverModels }), { auxiliary: added, ...story } = snapshot;
      expect(JSON.stringify(story)).toBe(JSON.stringify(alone.snapshot)); expect(added.snapshot).toMatchObject({ version: 3, providerProfileId: auxiliaryProfileId });
      expect([snapshot, added.snapshot].map((part) => part.textExecutionPlans.standaloneCharacter.candidates[0].modelId)).toEqual(["pinned-model", "auxiliary-model"]);
      expect(JSON.stringify(authoringExecutionSnapshotSchema.parse(snapshot))).toBe(JSON.stringify(snapshot));
      expect(authoringExecutionSnapshotSchema.safeParse({ ...snapshot, auxiliary: { ...added, snapshot: { ...added.snapshot, providerType: "openai" } } }).success).toBe(false);
      expect(warn).not.toHaveBeenCalled();

      const unprepared = await frozen(native, undefined, { discoverModels: (profileId) => { if (profileId === auxiliaryProfileId) throw new Error("private canary"); return discoverModels(profileId); } });
      expect(JSON.stringify(unprepared.snapshot)).toBe(JSON.stringify(alone.snapshot));
      expect(warn.mock.calls).toEqual([[{ event: "auxiliary_model_unavailable", source: "default_auxiliary", reason: "route_not_prepared", jobId: "job", providerProfileId: auxiliaryProfileId }]]); warn.mockRestore();
    });
  });

  describe("when the text model cannot be prepared", () => {
    const world = { kind: "world_concept", idempotencyKey: "key", target: { kind: "new_world" }, prompt: "A haunted coast." } as AuthoringSubmit;
    const source = { kind: "story_source", idempotencyKey: "key", target: { kind: "new_world" }, name: "chapter.txt", text: "A chapter.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "" } as AuthoringSubmit;
    const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };

    /** One run of a new job. `list` answers the request for the model list, `load` the one for the profile. */
    async function run(input: AuthoringSubmit | undefined, fail: { list?: () => never; load?: () => never; prompts?: () => never }, stopping?: AbortController) {
      const runtime = authoringRuntimeFixture(vi.fn()), dispatch = vi.fn(), warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
      Object.assign(runtime.provider, { providerType: "openrouter", executionRevision: "execution", authorityRevision: "authority", textSelection: { kind: "openrouter_preset", slug: "pinned-model" } });
      const repository = { claim: vi.fn(async () => claim), loadClaim: vi.fn(async () => null), readClaimInput: vi.fn(async () => input ?? runtime.input), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(),
        fail: vi.fn(async (_claim: unknown, _failure: unknown) => true), initializeExecutionSnapshot: vi.fn(async () => null) };
      const providers = { ...runtime.providers, inventory: { listModels: async () => ({ models: [] }) }, ...(fail.load ? { execution: { text: async () => fail.load!() } } : {}),
        ...(fail.prompts ? { prompts: { loadWorldGenerationPromptSnapshot: async () => fail.prompts!() } } : {}),
        authoringTextPlans: { nativePresetPlansEnabled: true, preparedExecutor: { execute: vi.fn() }, loadAuthority: vi.fn(), ports: { resolvePreset: async () => fail.list!(), discoverModels: async () => fail.list!() } } };
      const outcome = await createRuntimeAuthoringWorkerApplication({ repository: repository as never, providers: providers as never, sha256: authoringHash, nativePresetPlansEnabled: true, dispatch, ...(stopping ? { signal: stopping.signal } : {}) })
        .runNext({ workerId: "worker", leaseSeconds: 30 }).catch((error: unknown) => error);
      const logged = warn.mock.calls.map(([entry]) => entry); warn.mockRestore();
      expect(dispatch).not.toHaveBeenCalled(); expect(repository.initializeExecutionSnapshot).not.toHaveBeenCalled();
      return { outcome, stored: repository.fail.mock.calls.map(([, failure]) => failure), logged, providerProfileId: runtime.provider.id };
    }
    const listFails = () => { throw Object.assign(new Error("private canary"), { statusCode: 502 }); };

    it.each([["world", world], ["character", undefined], ["source", source]] as const)("stores a reason for a %s at once, and does not wait for its last lease", async (stage, input) => {
      const { outcome, stored, logged, providerProfileId } = await run(input, { list: listFails });
      expect(outcome).toBe(false);
      // The code is an old one: a page or an API from before this change would refuse its whole list for a new one.
      expect(stored).toEqual([{ code: "authoring_provider_unavailable", stage, retryable: true, issues: [] }]);
      expect(logged).toEqual([{ event: "authoring_preparation_failed", authoringJobId: "job", stageId: "stage", providerProfileId, code: null, statusCode: 502 }]);
    });

    it.each([
      ["a preset that the provider does not have", { list: () => { throw new OpenRouterPresetError("preset_missing"); } }, { code: "preset_missing", statusCode: null }],
      ["a model without room for input", { list: () => { throw Object.assign(new Error("private canary"), { code: "context_window_too_small" }); } }, { code: "context_window_too_small", statusCode: null }],
      ["a profile that was switched off after it was chosen", { load: () => { throw Object.assign(new Error("private canary"), { statusCode: 404 }); } }, { code: null, statusCode: 404 }]
    ])("stores a reason for %s", async (_case, fail, cause) => {
      const { stored, logged } = await run(world, fail);
      expect(stored).toEqual([expect.objectContaining({ code: "authoring_provider_unavailable", retryable: true })]);
      expect(logged).toEqual([expect.objectContaining({ event: "authoring_preparation_failed", ...cause })]);
    });

    it("leaves a step that says nothing about the provider to its lease", async () => {
      const lost = new Error("The database connection ended."), { outcome, stored, logged } = await run(world, { prompts: () => { throw lost; } });
      expect(outcome).toBe(lost); expect(stored).toEqual([]); expect(logged).toEqual([]);
    });

    it("stores nothing when the worker stops during the preparation", async () => {
      const stopping = new AbortController(), { outcome, stored, logged } = await run(world, { list: () => { stopping.abort(); return listFails(); } }, stopping);
      expect(outcome).toBe(false); expect(stored).toEqual([]); expect(logged).toEqual([]);
    });
  });

  it("clamps only source admission to a matching inventory cap and persists that snapshot cap", async () => {
    const claim = { jobId: "source-job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
    const source = { kind: "story_source" as const, idempotencyKey: "source-key", target: { kind: "new_world" as const }, name: "chapter.txt", text: "A chapter.", mode: "faithful" as const, boundaryParagraphId: "paragraph:0", instructions: "Extract facts." };
    const snapshot = { providerProfileId: "text-profile", model: "model-a", configurationHash: "a".repeat(64), contextWindowTokens: 400, maxOutputTokens: 256, requestTimeoutMs: 5000, prompts: {}, protocols: { source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION } };
    const repository = {
      claim: vi.fn(async () => claim), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(async () => true), fail: vi.fn(async () => true),
      loadClaim: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ input: source, snapshot, stageKey: "source:plan", parentOutputs: [] }),
      readClaimInput: vi.fn(async () => source), initializeExecutionSnapshot: vi.fn(async () => snapshot)
    };
    const text = vi.fn(async (_scope: unknown, _id: unknown, _role: unknown, _model: unknown, cap?: number) => ({ id: "text-profile", model: "model-a", contextWindowTokens: cap ?? 1000, maxOutputTokens: 256, requestTimeoutMs: 5000, temperature: 0, configuration: {} }));
    const application = createRuntimeAuthoringWorkerApplication({
      repository: repository as never,
      providers: { resolution: { resolveDirect: vi.fn(async () => ({ status: "resolved", providerProfileId: "text-profile", model: "model-a" })) }, execution: { text }, inventory: { listModels: vi.fn(async () => ({ models: [{ id: "model-a", contextWindowTokens: 400 }] })) }, prompts: { loadWorldGenerationPromptSnapshot: vi.fn(async () => ({ snapshot: {} })) }, promptTools: { content: () => "" } } as never,
      sha256: () => "a".repeat(64), dispatch: vi.fn(async () => null as never)
    });

    await application.runNext({ workerId: "worker", leaseSeconds: 30 });
    expect(text).toHaveBeenCalledWith({ ownerUserId: "owner" }, "text-profile", "text", "model-a", 400);
    expect(repository.initializeExecutionSnapshot).toHaveBeenCalledWith(claim, expect.objectContaining({ contextWindowTokens: 400, model: "model-a", protocols: expect.objectContaining({ source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION }) }));
  });

  it("records a final source budget failure when a fenced split cannot create child leaves", async () => {
    const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
    const source = { kind: "story_source" as const, idempotencyKey: "source-key", target: { kind: "new_world" as const }, name: "chapter.txt", text: "A chapter.", mode: "faithful" as const, boundaryParagraphId: "paragraph:0", instructions: "" };
    const loaded = { input: source, snapshot: { providerProfileId: "p", model: "m", configurationHash: "a".repeat(64), contextWindowTokens: 8192, maxOutputTokens: 256, requestTimeoutMs: 5000, prompts: {}, protocols: { source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION } }, stageKey: "source:chunk:source-chunk:0", parentOutputs: [] };
    const repository = {
      claim: vi.fn(async () => claim), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(async () => true), fail: vi.fn(async () => true),
      loadClaim: vi.fn(async () => loaded), splitSourceChunk: vi.fn(async () => false)
    };
    const application = createRuntimeAuthoringWorkerApplication({
      repository: repository as never,
      providers: {} as never,
      sha256: () => "a".repeat(64), dispatch: vi.fn(async () => { throw new SourceExtractionSplitNeededError("source-chunk:0"); })
    });

    await expect(application.runNext({ workerId: "worker", leaseSeconds: 30 })).resolves.toBe(false);
    expect(repository.splitSourceChunk).toHaveBeenCalledWith(claim, "source-chunk:0");
    expect(repository.fail).toHaveBeenCalledWith(claim, expect.objectContaining({ code: "source_requires_larger_context", stage: "source", retryable: false }));
  });

  it("does not claim after runtime shutdown has started", async () => {
    const controller = new AbortController();
    controller.abort();
    const repository = { claim: vi.fn(), heartbeat: vi.fn(), checkpoint: vi.fn(), fail: vi.fn() };
    const application = createRuntimeAuthoringWorkerApplication({
      repository: repository as never, signal: controller.signal, sha256: () => "a".repeat(64),
      providers: {} as never
    });
    await expect(application.runNext({ workerId: "worker", leaseSeconds: 30 })).resolves.toBe(false);
    expect(repository.claim).not.toHaveBeenCalled();
  });

  it.each([false, new Error("heartbeat failed")])("stops guarded work when heartbeat returns or throws %p", async (heartbeatResult) => {
    const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
    const loaded = { input: { kind: "character", prompt: "prompt", target: { kind: "new_world" }, content: {} }, snapshot: { providerProfileId: "p", model: "m", configurationHash: "a".repeat(64), contextWindowTokens: 1, maxOutputTokens: 1, requestTimeoutMs: 1, prompts: {}, protocols: {} }, stageKey: "character:hero", parentOutputs: [] };
    const repository = { claim: vi.fn(async () => claim), heartbeat: vi.fn(async () => { if (heartbeatResult instanceof Error) throw heartbeatResult; return heartbeatResult; }), checkpoint: vi.fn(async () => true), fail: vi.fn(async () => true), loadClaim: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(loaded), readClaimInput: vi.fn(async () => loaded.input), initializeExecutionSnapshot: vi.fn(async () => loaded.snapshot) };
    const application = createRuntimeAuthoringWorkerApplication({ repository: repository as never, providers: withAuxiliaryText({ resolution: { resolveDirect: vi.fn(async () => ({ status: "resolved", providerProfileId: "p", model: "m" })) }, execution: { text: vi.fn(async () => ({ id: "p", model: "m", contextWindowTokens: 1, maxOutputTokens: 1, requestTimeoutMs: 1, temperature: 0, configuration: {} })) }, prompts: { loadWorldGenerationPromptSnapshot: vi.fn(async () => ({ snapshot: {} })) }, promptTools: { content: () => "" } }) as never, sha256: () => "a".repeat(64), heartbeatMilliseconds: 1, dispatch: async (stage) => { await new Promise((resolve) => setTimeout(resolve, 5)); if (!await stage.currentClaim!()) throw { authoringFailure: { code: "authoring_cancelled", stage: "character", retryable: false, issues: [] } }; throw new Error("guard did not stop"); } });
    await expect(application.runNext({ workerId: "worker", leaseSeconds: 1 })).resolves.toBe(false);
    expect(repository.heartbeat).toHaveBeenCalledWith(claim, 1);
    expect(repository.checkpoint).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it("disposes its heartbeat timer and abort listener after a completed execution", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const claim = { jobId: "job", stageId: "stage", ownerUserId: "owner", jobGeneration: 1, stageGeneration: 1, leaseToken: "token", leaseExpiresAt: "2026-09-06T00:00:30.000Z" };
    const output = { kind: "character", character: { id: "hero", name: "Hero" } } as never;
    const repository = { claim: vi.fn(async () => claim), heartbeat: vi.fn(async () => true), checkpoint: vi.fn(async () => true), fail: vi.fn(async () => true), loadClaim: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ input: { kind: "character" }, snapshot: {}, stageKey: "character:hero", parentOutputs: [] }), readClaimInput: vi.fn(async () => ({ kind: "character" })), initializeExecutionSnapshot: vi.fn(async () => ({})) };
    const application = createRuntimeAuthoringWorkerApplication({ repository: repository as never, providers: withAuxiliaryText({ resolution: { resolveDirect: vi.fn(async () => ({ status: "resolved", providerProfileId: "p", model: "m" })) }, execution: { text: vi.fn(async () => ({ id: "p", model: "m", contextWindowTokens: 1, maxOutputTokens: 1, requestTimeoutMs: 1, temperature: 0, configuration: {} })) }, prompts: { loadWorldGenerationPromptSnapshot: vi.fn(async () => ({ snapshot: {} })) }, promptTools: { content: () => "" } }) as never, signal: controller.signal, sha256: () => "a".repeat(64), heartbeatMilliseconds: 1, dispatch: vi.fn(async () => output) });
    await expect(application.runNext({ workerId: "worker", leaseSeconds: 1 })).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
