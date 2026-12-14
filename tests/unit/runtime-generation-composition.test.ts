import { describe, expect, it, vi } from "vitest";
import type {
  GenerationApplication,
  GenerationClaimRepository,
  GenerationCommandRepository,
  GenerationExecutor,
  GenerationWorkerApplication,
  IllustrationApplication,
  MemoryApplication
} from "../../packages/application/src/index.js";
import type { GenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import { createApiGenerationApplication, createCacheMarkerModelResolver } from "../../services/runtime/src/generation-api-composition.js";
import {
  createWorkerGenerationApplication,
  type WorkerGenerationCompositionFactories
} from "../../services/runtime/src/generation-worker-composition.js";
import type {
  ApiGenerationProviderCollaborators,
  WorkerGenerationProviderCollaborators
} from "../../services/runtime/src/provider-application-composition.js";

const apiProviders = {
  prompts: { loadGenerationPromptSnapshot: vi.fn() },
  promptTools: { protocolVersion: vi.fn(), content: vi.fn() },
  reads: { getTurnCosts: vi.fn() },
} as unknown as ApiGenerationProviderCollaborators;

describe("createApiGenerationApplication", () => {
  it("provides every command without querying during construction", () => {
    const query = vi.fn();
    const pool = { query } as unknown as DatabasePool;

    const application = createApiGenerationApplication(pool, apiProviders);

    expect(application).toMatchObject({
      enqueueAppend: expect.any(Function),
      enqueueReplacement: expect.any(Function),
      getJob: expect.any(Function),
      getResult: expect.any(Function),
      retry: expect.any(Function),
      cancel: expect.any(Function),
      discard: expect.any(Function)
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("constructs the command repository and API application exactly once", () => {
    const pool = {} as DatabasePool;
    const repository = {} as GenerationCommandRepository;
    const application = {} as GenerationApplication;
    const createCommandRepository = vi.fn(() => repository);
    const createApplication = vi.fn(() => application);

    const result = createApiGenerationApplication(pool, apiProviders, {
      createApplication,
      createCommandRepository
    });

    expect(result).toBe(application);
    expect(createCommandRepository).toHaveBeenCalledOnce();
    expect(createCommandRepository).toHaveBeenCalledWith(pool);
    expect(createApplication).toHaveBeenCalledOnce();
    expect(createApplication).toHaveBeenCalledWith(repository);
  });
});

describe("createCacheMarkerModelResolver", () => {
  const profileId = "10000000-0000-4000-8000-000000000001";
  const scope = { ownerUserId: "owner", campaignId: "campaign", requestedProviderProfileId: profileId, requestedModel: "" };
  function resolver(providerType: string, models: readonly Record<string, unknown>[] | Error, model = "vendor/explicit") {
    const query = vi.fn(async (sql: string) => sql.includes("FROM campaigns")
      ? { rows: [{ textProviderProfileId: profileId }] }
      : { rows: [{ id: profileId }] });
    const listModels = vi.fn(async () => { if (models instanceof Error) throw models; return { models }; });
    const providers = {
      execution: { text: vi.fn(async () => ({ id: profileId, providerType, model })) },
      responseFormatInventory: { listModels }
    } as unknown as Parameters<typeof createCacheMarkerModelResolver>[1];
    return { resolve: createCacheMarkerModelResolver({ query } as unknown as DatabasePool, providers), listModels };
  }

  it("freezes the selected OpenRouter model when its listing has a cache-write price", async () => {
    const models = [{ id: "vendor/explicit", promptCacheWritePriced: true }, { id: "vendor/automatic" }];
    expect(await resolver("openrouter", models).resolve(scope)).toBe("vendor/explicit");
    expect(await resolver("openrouter", models).resolve({ ...scope, requestedModel: "vendor/automatic" })).toBeNull();
    expect(await resolver("openrouter", models, "vendor/automatic").resolve(scope)).toBeNull();
  });

  it("freezes nothing for a preset, another provider type, or a listing that cannot be read", async () => {
    const priced = [{ id: "vendor/explicit", promptCacheWritePriced: true }];
    expect(await resolver("openrouter", priced).resolve({ ...scope, requestedModel: "@preset/writer" })).toBeNull();
    const anthropic = resolver("anthropic", priced);
    expect(await anthropic.resolve(scope)).toBeNull();
    expect(anthropic.listModels).not.toHaveBeenCalled();
    expect(await resolver("openrouter", new Error("unavailable")).resolve(scope)).toBeNull();
  });
});

describe("createWorkerGenerationApplication", () => {
  it("constructs the execution repository, executor, collaborators, and worker application exactly once", () => {
    const pool = {} as DatabasePool;
    const repository = {} as GenerationClaimRepository & GenerationExecutionRepository;
    const executor = {} as GenerationExecutor;
    const application = {} as GenerationWorkerApplication;
    const illustration = {} as IllustrationApplication;
    const memory = { generation: {} } as MemoryApplication;
    const collaborators = {} as never;
    const providers = {} as WorkerGenerationProviderCollaborators;
    const factories = {
      createApplication: vi.fn(() => application),
      createCollaborators: vi.fn(() => collaborators),
      createExecutor: vi.fn(() => executor),
      createRepository: vi.fn(() => repository)
    } satisfies WorkerGenerationCompositionFactories;

    const result = createWorkerGenerationApplication(pool, illustration, memory, providers, factories);

    expect(result).toBe(application);
    expect(factories.createCollaborators).toHaveBeenCalledOnce();
    expect(factories.createCollaborators).toHaveBeenCalledWith(pool, illustration, memory, providers);
    expect(factories.createRepository).toHaveBeenCalledOnce();
    expect(factories.createRepository).toHaveBeenCalledWith(pool);
    expect(factories.createExecutor).toHaveBeenCalledOnce();
    expect(factories.createExecutor).toHaveBeenCalledWith({
      pool,
      repository,
      collaborators
    });
    expect(factories.createApplication).toHaveBeenCalledOnce();
    expect(factories.createApplication).toHaveBeenCalledWith({
      claims: repository,
      executor
    });
  });
});
