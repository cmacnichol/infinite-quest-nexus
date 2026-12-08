import { describe, expect, it, vi } from "vitest";
import { runWorker } from "../../services/worker/src/worker.js";
import { createRuntimeAuthoringWorkerApplication } from "../../services/runtime/src/authoring-composition.js";
import { authoringHash, authoringRuntimeFixture, authoringResult } from "../helpers/authoring-runtime.js";
import { inertWorkerIllustration, inertWorkerMemory } from "../helpers/memory-applications.js";

vi.mock("../../services/runtime/src/private-asset-maintenance-composition.js", () => ({
  createPrivateAssetMaintenanceComposition: async () => ({ scheduler: { tick: async () => ({ completed: 0 }) }, close: async () => undefined })
}));
vi.mock("../../services/runtime/src/illustration-asset-publication-composition.js", () => ({
  createPrivateIllustrationAssetPublicationComposition: async () => ({ coordinator: { recoverNextFinalization: async () => ({ outcome: "completed" }) }, close: async () => undefined })
}));
vi.mock("../../packages/database/src/generation-execution-repository.js", async (original) => ({
  ...await original<typeof import("../../packages/database/src/generation-execution-repository.js")>(),
  reconcileNextAcceptedStreamingIllustration: async () => false
}));
import type {
  GenerationApplication,
  GenerationEventSource,
  GenerationWorkerApplication,
  IllustrationApplication,
  IllustrationWorkerApplication,
  MemoryApplication,
  MemoryWorkerApplication,
  WorldCampaignApplication
  , AuthoringWorkerApplication
  , AuthoringApplication
} from "../../packages/application/src/index.js";
import type { RuntimeConfig } from "../../packages/database/src/config.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import type { ProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import type {
  ApiProviderApplicationComposition,
  WorkerProviderApplicationComposition
} from "../../services/runtime/src/provider-application-composition.js";
import type { ProviderApiTransportAdapter } from "../../services/api/src/provider-application-adapter.js";
import {
  dispatchRuntimeRole,
  type RuntimeRoleDependencies
} from "../../services/runtime/src/runtime-role.js";

const pool = {} as DatabasePool;
const apiGeneration = { kind: "api-generation" } as unknown as GenerationApplication;
const workerGeneration = { kind: "worker-generation" } as unknown as GenerationWorkerApplication;
const illustration = { kind: "illustration" } as unknown as IllustrationApplication;
const workerIllustration = { kind: "worker-illustration" } as unknown as IllustrationWorkerApplication;
const memory = { kind: "memory" } as unknown as MemoryApplication;
const workerMemory = { kind: "worker-memory" } as unknown as MemoryWorkerApplication;
const workerAuthoring = { kind: "worker-authoring", runNext: async () => false } as unknown as AuthoringWorkerApplication;
const apiAuthoring = { kind: "api-authoring" } as unknown as AuthoringApplication;
const worldCampaign = { kind: "world-campaign" } as unknown as WorldCampaignApplication;
const generationEvents = { kind: "generation-events" } as unknown as GenerationEventSource;
const providerTransport = { kind: "provider-transport" } as unknown as ProviderTransport;
const apiGenerationProviders = { kind: "api-generation-providers" };
const apiIllustrationProviders = { kind: "api-illustration-providers" };
const apiChronicleProviders = { kind: "api-chronicle-providers" };
const apiInfiniteWorldsProviders = { kind: "api-infinite-worlds-providers" };
const apiProviders = {
  kind: "api-providers",
  generation: apiGenerationProviders,
  illustration: apiIllustrationProviders,
  chronicle: apiChronicleProviders,
  worldGeneration: { kind: "api-world-generation-providers" },
  characterOrganization: { kind: "api-character-organization-providers" },
  infiniteWorlds: apiInfiniteWorldsProviders,
} as unknown as ApiProviderApplicationComposition;
const workerGenerationProviders = { kind: "worker-generation-providers" };
const workerIllustrationProviders = { kind: "worker-illustration-providers" };
const workerChronicleProviders = { kind: "worker-chronicle-providers" };
const workerProviders = {
  kind: "worker-providers",
  generation: workerGenerationProviders,
  illustration: workerIllustrationProviders,
  chronicle: workerChronicleProviders,
  worldGeneration: { kind: "worker-world-generation-providers" },
} as unknown as WorkerProviderApplicationComposition;
const providerApiAdapter = { kind: "provider-api-adapter" } as unknown as ProviderApiTransportAdapter;

function config(role: RuntimeConfig["role"]): RuntimeConfig {
  return {
    role,
    migrationDirectory: "database/migrations",
    migrationWaitSeconds: 17,
    allowMaintenanceMigrations: false,
    host: "127.0.0.1",
    port: 8080,
    credentialEncryptionKey: "role-secret"
  } as RuntimeConfig;
}

const defaultStoryMemoryOperatorConfig = {
  installedCapability: null,
  enforceEnabled: false,
  pointOfViewContextEnabled: false,
  castDiscoveryEnabled: false,
  castAutoMatchEnabled: false,
  stablePrefixContextEnabled: false
} as const;

function dependencies(controller: AbortController) {
  const server = {
    listen: vi.fn(async () => {
      setTimeout(() => controller.abort(), 0);
    }),
    close: vi.fn(async () => undefined)
  };
  return {
    server,
    values: {
      buildServer: vi.fn(async () => server),
      createApiGeneration: vi.fn(() => apiGeneration),
      createApiProviders: vi.fn(() => apiProviders),
      createWorkerProviders: vi.fn(() => workerProviders),
      createProviderApiAdapter: vi.fn(() => providerApiAdapter),
      createApiIllustration: vi.fn(() => illustration),
      createApiMemory: vi.fn(() => memory),
      createApiWorldCampaign: vi.fn(() => worldCampaign),
      createWorkerMemory: vi.fn(() => workerMemory),
      createWorkerIllustration: vi.fn(() => workerIllustration),
      createWorkerGeneration: vi.fn(() => workerGeneration),
      createWorkerAuthoring: vi.fn(() => workerAuthoring),
      createApiAuthoring: vi.fn(() => apiAuthoring),
      migrateDatabase: vi.fn(async () => []),
      runWorker: vi.fn(async () => undefined),
      waitForDatabaseMigrations: vi.fn(async () => undefined)
    } satisfies RuntimeRoleDependencies
  };
}

describe("runtime role generation composition", () => {
  it("loads settings after schema readiness and passes resolved config to providers and worker", async () => {
    const controller = new AbortController(), { values } = dependencies(controller);
    const resolved = { ...config("worker"), textProviderConcurrency: 7 };
    const dispose = vi.fn(async () => undefined);
    const resolveSettings = vi.fn(async () => ({ config: resolved, dispose }));
    await dispatchRuntimeRole(config("worker"), pool, controller.signal, { ...values, resolveSettings }, providerTransport, generationEvents);
    expect(values.waitForDatabaseMigrations.mock.invocationCallOrder[0]).toBeLessThan(resolveSettings.mock.invocationCallOrder[0]!);
    expect(resolveSettings.mock.invocationCallOrder[0]).toBeLessThan(values.createWorkerProviders.mock.invocationCallOrder[0]!);
    expect(values.createWorkerProviders).toHaveBeenCalledWith(pool, "role-secret", providerTransport, resolved);
    expect(values.runWorker).toHaveBeenCalledWith(pool, resolved, controller.signal, expect.any(Object));
    expect(dispose).toHaveBeenCalledOnce();
  });
  it.each(["api", "all"] as const)("forwards cast context capability to new-job capture in the %s role", async (role) => {
    const controller = new AbortController(), { values } = dependencies(controller);
    await dispatchRuntimeRole({ ...config(role), castContextEnabled: true }, pool, controller.signal, values, providerTransport, generationEvents);
    expect(values.createApiGeneration).toHaveBeenCalledWith(pool, apiGenerationProviders, expect.objectContaining({ castContextEnabled: true }));
  });
  it.each(["api", "all"] as const)("forwards the stable-prefix setting to new-job capture in the %s role", async (role) => {
    for (const stablePrefixContextEnabled of [true, false]) {
      const controller = new AbortController(), { values } = dependencies(controller);
      await dispatchRuntimeRole({ ...config(role), stablePrefixContextEnabled }, pool, controller.signal, values, providerTransport, generationEvents);
      expect(values.createApiGeneration).toHaveBeenCalledWith(pool, apiGenerationProviders, expect.objectContaining({ stablePrefixContextEnabled }));
    }
  });
  it.each(["api", "all"] as const)("enables V3 only when the %s role has editing and a cast API", async (role) => {
    for (const [editing, hasCast] of [[false, true], [true, false], [true, true]] as const) {
      const controller = new AbortController(), { values } = dependencies(controller);
      const createApiCast = vi.fn(() => ({} as never));
      await dispatchRuntimeRole({ ...config(role), castContextEnabled: true, castEditingEnabled: editing }, pool, controller.signal,
        { ...values, ...(hasCast ? { createApiCast } : {}) }, providerTransport, generationEvents);
      expect(values.createApiGeneration).toHaveBeenCalledWith(pool, apiGenerationProviders,
        expect.objectContaining({ castContextEnabled: true, castEditingEnabled: editing && hasCast }));
      expect(values.createApiProviders).toHaveBeenCalledWith(pool, "role-secret", providerTransport,
        expect.objectContaining({ castEditingEnabled: editing && hasCast }));
    }
  });
  it.each(["api", "all"] as const)("the Point-of-View marker is frozen with cast editing on and cast context off in the %s role", async (role) => {
    for (const [editing, hasCast] of [[false, true], [true, false], [true, true]] as const) {
      const controller = new AbortController(), { values } = dependencies(controller);
      const createApiCast = vi.fn(() => ({} as never));
      await dispatchRuntimeRole({ ...config(role), castContextEnabled: false, castEditingEnabled: editing }, pool, controller.signal,
        { ...values, ...(hasCast ? { createApiCast } : {}) }, providerTransport, generationEvents);
      expect(values.createApiGeneration).toHaveBeenLastCalledWith(pool, apiGenerationProviders,
        expect.objectContaining({ pointOfViewContextEnabled: editing && hasCast }));
      expect(values.createApiGeneration).toHaveBeenLastCalledWith(pool, apiGenerationProviders,
        expect.not.objectContaining({ castContextEnabled: expect.anything(), castEditingEnabled: expect.anything() }));
    }
  });
  it.each(["api", "all"] as const)("threads the Character tracking installation flags whether or not cast context is on in the %s role", async (role) => {
    for (const castContextEnabled of [false, true]) {
      const controller = new AbortController(), { values } = dependencies(controller);
      await dispatchRuntimeRole({ ...config(role), castContextEnabled, castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: true },
        pool, controller.signal, { ...values, createApiCast: vi.fn(() => ({} as never)) }, providerTransport, generationEvents);
      expect(values.createApiGeneration).toHaveBeenLastCalledWith(pool, apiGenerationProviders, expect.objectContaining({
        pointOfViewContextEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: true }));
    }
  });
  it.each(["api", "all"] as const)("supplies API discovery recovery collaborators in the %s role", async (role) => {
    const controller = new AbortController(), { values } = dependencies(controller), roleConfig = config(role);
    const cast = { retryDiscovery: async () => ({ jobId: "fixture", retryGeneration: 1 }) } as never;
    const createApiCast = vi.fn(() => cast);
    await dispatchRuntimeRole(roleConfig, pool, controller.signal, { ...values, createApiCast }, providerTransport, generationEvents);
    expect(createApiCast).toHaveBeenCalledWith(pool, roleConfig, apiGenerationProviders);
    expect(values.buildServer).toHaveBeenCalledWith(expect.objectContaining({ cast }));
  });
  it.each(["worker", "all"] as const)("wires automatic Flesh out only with character editing in the %s role", async (role) => {
    for (const enabled of [false, true]) {
      const controller = new AbortController(), { values } = dependencies(controller), castFleshOut = { runNext: vi.fn(async () => false) };
      const factory = vi.fn(() => castFleshOut), startWorker = vi.fn<RuntimeRoleDependencies["runWorker"]>(async () => undefined);
      await dispatchRuntimeRole({ ...config(role), castEditingEnabled: enabled }, pool, controller.signal, { ...values, runWorker: startWorker, createWorkerCastFleshOut: factory }, providerTransport, generationEvents);
      expect(factory).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(startWorker.mock.calls[0]![3].castFleshOut).toBe(enabled ? castFleshOut : undefined);
    }
  });
  it.each(["worker", "all"] as const)("wires the discovery worker only when enabled in the %s role", async (role) => {
    for (const enabled of [false, true]) {
      const controller = new AbortController(), { values } = dependencies(controller);
      const castDiscovery = { runNext: vi.fn(async () => false) };
      const factory = vi.fn(() => castDiscovery);
      const startWorker = vi.fn<RuntimeRoleDependencies["runWorker"]>(async () => undefined);
      const roleConfig = { ...config(role), castDiscoveryEnabled: enabled };
      await dispatchRuntimeRole(roleConfig, pool, controller.signal, { ...values, runWorker: startWorker, createWorkerCastDiscovery: factory }, providerTransport, generationEvents);
      expect(factory).toHaveBeenCalledTimes(enabled ? 1 : 0);
      const workerDependencies = startWorker.mock.calls[0]![3];
      if (enabled) {
        expect(factory).toHaveBeenCalledWith(pool, roleConfig, workerGenerationProviders);
        expect(workerDependencies.castDiscovery).toBe(castDiscovery);
      } else expect(workerDependencies).not.toHaveProperty("castDiscovery");
    }
  });
  it.each([
    ["worker", false], ["worker", true], ["all", false], ["all", true]
  ] as const)("%s production scheduler claims authoring only when rollout is %s", async (role, enabled) => {
    const controller = new AbortController();
    const { values, server } = dependencies(controller);
    server.listen.mockImplementation(async () => undefined);
    const runtime = authoringRuntimeFixture(async () => authoringResult("unused"));
    // Stop as soon as the enabled lane is observed; otherwise it can poll a
    // second time before the generation lane's next eligible rotation.
    const claim = vi.fn(async () => { controller.abort(); return null; });
    const createAuthoring = vi.fn((_pool: DatabasePool, providers: WorkerProviderApplicationComposition["worldGeneration"], signal: AbortSignal) => createRuntimeAuthoringWorkerApplication({ repository: { claim } as never, providers, signal, sha256: authoringHash }));
    let rotations = 0;
    const generation = { claimNext: async () => { if (++rotations === 2) controller.abort(); return null; }, executeClaimed: async () => false };
    const roleConfig = { ...config(role), aiAuthoringJobsEnabled: enabled, workerGenerationConcurrency: 1, workerPollIntervalMs: 1, workerLeaseSeconds: 7 };
    await dispatchRuntimeRole(roleConfig, pool, controller.signal, {
      ...values,
      createWorkerProviders: () => ({ ...workerProviders, worldGeneration: runtime.providers as WorkerProviderApplicationComposition["worldGeneration"] }),
      createWorkerAuthoring: createAuthoring,
      createWorkerGeneration: () => generation,
      createWorkerIllustration: () => inertWorkerIllustration,
      createWorkerMemory: () => inertWorkerMemory,
      runWorker
    }, providerTransport, generationEvents);
    expect(createAuthoring).toHaveBeenCalledWith(pool, runtime.providers, controller.signal);
    expect(claim).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (enabled) expect(claim).toHaveBeenCalledWith(expect.any(String), 7);
    if (role === "all") {
      expect(values.buildServer).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ aiAuthoringJobsEnabled: enabled }) }));
      expect(server.close).toHaveBeenCalledOnce();
    }
  });
  it("constructs only the API graph and HTTP server for the API role", async () => {
    const controller = new AbortController();
    const { server, values } = dependencies(controller);

    await dispatchRuntimeRole(config("api"), pool, controller.signal, values, providerTransport, generationEvents);

    expect(values.createApiGeneration).toHaveBeenCalledOnce();
    expect(values.createApiProviders).toHaveBeenCalledWith(pool, "role-secret", providerTransport, expect.objectContaining({ credentialEncryptionKey: "role-secret" }));
    expect(values.createWorkerProviders).not.toHaveBeenCalled();
    expect(values.createApiGeneration).toHaveBeenCalledWith(pool, apiGenerationProviders, defaultStoryMemoryOperatorConfig);
    expect(values.createApiIllustration).toHaveBeenCalledWith(pool, apiIllustrationProviders);
    expect(values.createApiMemory).toHaveBeenCalledWith(pool, apiChronicleProviders);
    expect(values.createApiWorldCampaign).toHaveBeenCalledOnce();
    expect(values.createApiWorldCampaign).toHaveBeenCalledWith(pool, apiProviders, false);
    expect(values.createWorkerGeneration).not.toHaveBeenCalled();
    expect(values.buildServer).toHaveBeenCalledOnce();
    expect(values.buildServer).toHaveBeenCalledWith({
      config: expect.objectContaining({ role: "api" }),
      pool,
      generation: apiGeneration,
      illustration,
      memory,
      providers: providerApiAdapter,
      generationEvents,
      worldCampaign,
      authoring: apiAuthoring,
      infiniteWorldsProviders: apiInfiniteWorldsProviders,
    });
    expect(values.runWorker).not.toHaveBeenCalled();
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("constructs only the worker graph for the worker role", async () => {
    const controller = new AbortController();
    const { values } = dependencies(controller);

    await dispatchRuntimeRole(config("worker"), pool, controller.signal, values, providerTransport, undefined);

    expect(values.waitForDatabaseMigrations).toHaveBeenCalledWith(
      pool,
      "database/migrations",
      17_000
    );
    expect(values.createWorkerGeneration).toHaveBeenCalledOnce();
    expect(values.createWorkerProviders).toHaveBeenCalledWith(pool, "role-secret", providerTransport, expect.objectContaining({ credentialEncryptionKey: "role-secret" }));
    expect(values.createApiProviders).not.toHaveBeenCalled();
    expect(values.createApiIllustration).toHaveBeenCalledWith(pool, workerIllustrationProviders);
    expect(values.createApiMemory).toHaveBeenCalledWith(pool, workerChronicleProviders);
    expect(values.createWorkerGeneration).toHaveBeenCalledWith(
      pool, illustration, memory, workerGenerationProviders,
    );
    expect(values.createWorkerAuthoring).toHaveBeenCalledWith(pool, workerProviders.worldGeneration, controller.signal);
    expect(values.runWorker).toHaveBeenCalledOnce();
    expect(values.runWorker).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({ role: "worker" }),
      controller.signal,
      {
        generation: workerGeneration,
        illustration: workerIllustration,
        generationIllustration: illustration,
        memory: workerMemory,
        authoring: workerAuthoring
      }
    );
    expect(values.createApiGeneration).not.toHaveBeenCalled();
    expect(values.createApiWorldCampaign).not.toHaveBeenCalled();
    expect(values.buildServer).not.toHaveBeenCalled();
    expect(values.migrateDatabase).not.toHaveBeenCalled();
  });

  it("constructs both isolated generation graphs once over the shared pool for the all role", async () => {
    const controller = new AbortController();
    const { server, values } = dependencies(controller);

    await dispatchRuntimeRole(config("all"), pool, controller.signal, values, providerTransport, generationEvents);

    expect(values.createApiGeneration).toHaveBeenCalledOnce();
    expect(values.createApiProviders).toHaveBeenCalledWith(pool, "role-secret", providerTransport, expect.objectContaining({ credentialEncryptionKey: "role-secret" }));
    expect(values.createWorkerProviders).toHaveBeenCalledWith(pool, "role-secret", providerTransport, expect.objectContaining({ credentialEncryptionKey: "role-secret" }));
    expect(values.createApiGeneration).toHaveBeenCalledWith(pool, apiGenerationProviders, defaultStoryMemoryOperatorConfig);
    expect(values.createApiWorldCampaign).toHaveBeenCalledOnce();
    expect(values.createApiWorldCampaign).toHaveBeenCalledWith(pool, apiProviders, false);
    expect(values.createWorkerGeneration).toHaveBeenCalledOnce();
    expect(values.createWorkerGeneration).toHaveBeenCalledWith(
      pool, illustration, memory, workerGenerationProviders,
    );
    expect(values.createWorkerAuthoring).toHaveBeenCalledWith(pool, workerProviders.worldGeneration, controller.signal);
    expect(values.buildServer).toHaveBeenCalledWith({
      config: expect.objectContaining({ role: "all" }),
      pool,
      generation: apiGeneration,
      illustration,
      memory,
      providers: providerApiAdapter,
      generationEvents,
      worldCampaign,
      authoring: apiAuthoring,
      infiniteWorldsProviders: apiInfiniteWorldsProviders,
    });
    expect(values.runWorker).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({ role: "all" }),
      controller.signal,
      {
        generation: workerGeneration,
        illustration: workerIllustration,
        generationIllustration: illustration,
        memory: workerMemory,
        authoring: workerAuthoring
      }
    );
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("passes the resolved Story Memory operator configuration to the API graph", async () => {
    const controller = new AbortController();
    const { values } = dependencies(controller);

    await dispatchRuntimeRole({
      ...config("api"), storyMemoryCapability: "r3", storyMemoryEnforceEnabled: true
    }, pool, controller.signal, values, providerTransport, generationEvents);

    expect(values.createApiGeneration).toHaveBeenCalledWith(pool, apiGenerationProviders, {
      installedCapability: "r3",
      enforceEnabled: true,
      pointOfViewContextEnabled: false,
      castDiscoveryEnabled: false,
      castAutoMatchEnabled: false,
      stablePrefixContextEnabled: false
    });
  });

  it("constructs no generation graph, provider collaborator, or server for migrate", async () => {
    const controller = new AbortController();
    const { values } = dependencies(controller);

    await dispatchRuntimeRole(config("migrate"), pool, controller.signal, values, providerTransport, undefined);

    expect(values.migrateDatabase).toHaveBeenCalledWith(
      pool,
      "database/migrations",
      { allowMaintenanceMigrations: true }
    );
    expect(values.createApiGeneration).not.toHaveBeenCalled();
    expect(values.createApiWorldCampaign).not.toHaveBeenCalled();
    expect(values.createWorkerGeneration).not.toHaveBeenCalled();
    expect(values.buildServer).not.toHaveBeenCalled();
    expect(values.runWorker).not.toHaveBeenCalled();
    expect(values.waitForDatabaseMigrations).not.toHaveBeenCalled();
  });
});    it.each(["api", "all"] as const)("preserves original deployment gates for installation edits in %s", async (role) => {
      const controller = new AbortController(), { values } = dependencies(controller);
      const bootstrap = { ...config(role), castEditingEnabled: true };
      const effective = { ...bootstrap, castEditingEnabled: false };
      await dispatchRuntimeRole(bootstrap, pool, controller.signal, { ...values, resolveSettings: async () => ({config:effective,bootstrap,dispose:async()=>{}}) }, providerTransport, generationEvents);
      expect(values.buildServer).toHaveBeenCalledWith(expect.objectContaining({config:effective,settingsBootstrap:bootstrap}));
    });
