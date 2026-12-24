import { hostname } from "node:os";
import type {
  GenerationWorkerApplication,
  AuthoringWorkerApplication,
  CastDiscoveryWorkerApplication,
  CastFleshOutWorkerApplication,
  IllustrationApplication,
  IllustrationWorkerApplication,
  MemoryWorkerApplication
} from "../../../packages/application/src/index.js";
import type { RuntimeConfig } from "../../../packages/database/src/config.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import { reconcileNextAcceptedStreamingIllustration } from "../../../packages/database/src/generation-execution-repository.js";
import { archiveErrorCodeSchema } from "../../../packages/contracts/src/archives.js";
import { logger } from "../../../packages/logger/src/index.js";
import {
  createPrivateAssetMaintenanceComposition,
  type PrivateAssetMaintenanceComposition
} from "../../runtime/src/private-asset-maintenance-composition.js";
import {
  createPrivateIllustrationAssetPublicationComposition,
  type PrivateIllustrationAssetPublicationComposition
} from "../../runtime/src/illustration-asset-publication-composition.js";
import { runImageJob } from "../../runtime/src/illustration-image-job-adapter.js";
import { createReferencePhotoReader } from "../../runtime/src/illustration-reference-photos.js";
import {
  createProductionSystemArchiveWorkerLane,
  type ProductionSystemArchiveWorkerLane,
} from "./system-archive-worker.js";

import { createActivityComposition } from "../../runtime/src/activity-composition.js";

export type WorkerDependencies = Readonly<{
  cancellationSignal?: AbortSignal;
  generation: GenerationWorkerApplication;
  illustration: IllustrationWorkerApplication;
  generationIllustration?: IllustrationApplication;
  memory: MemoryWorkerApplication;
  authoring?: AuthoringWorkerApplication;
  castDiscovery?: CastDiscoveryWorkerApplication;
  castFleshOut?: CastFleshOutWorkerApplication;
  optionalLanes?: WorkerOptionalLanes;
}>;

export type WorkerOptionalLanes = Readonly<{
  illustration(): Promise<boolean>;
  chronicle(): Promise<boolean>;
  asset(): Promise<boolean>;
  systemArchive?(): Promise<boolean>;
  authoring?(): Promise<boolean>;
  authoringCleanup?(): Promise<boolean>;
  castDiscovery?(): Promise<boolean>;
  castFleshOut?(): Promise<boolean>;
  activityMaintenance?(): Promise<boolean>;
}>;

export type StartedGeneration = Readonly<{
  jobId: string;
  campaignId: string;
  jobAttempt: number;
  execution: Promise<boolean>;
}>;

function logGenerationWorkerFailure(fields: Readonly<Record<string, unknown>>): void {
  try {
    logger.error(fields);
  } catch {
    // A diagnostics failure must leave the scheduler available for another claim.
  }
}

export async function startNextGeneration(
  generation: GenerationWorkerApplication,
  workerId: string,
  leaseSeconds: number
): Promise<StartedGeneration | null> {
  const claimed = await generation.claimNext({ workerId, leaseSeconds });
  if (!claimed) return null;

  logger.info({
    event: "turn_generation_claimed",
    generationJobId: claimed.jobId,
    campaignId: claimed.campaignId,
    providerProfileId: claimed.providerProfileId,
    expectedTurnNumber: claimed.expectedTurnNumber,
    operationKind: claimed.operationKind,
    jobAttempt: claimed.attempts,
    workerId,
    leaseSeconds
  });
  return {
    jobId: claimed.jobId,
    campaignId: claimed.campaignId,
    jobAttempt: claimed.attempts,
    execution: generation.executeClaimed({ workerId, leaseSeconds, claim: claimed })
  };
}

type DisposableWait = Readonly<{
  promise: Promise<void>;
  dispose(): void;
}>;

function createDisposableWait(milliseconds: number, signal: AbortSignal): DisposableWait {
  let dispose: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    let settled = false;
    let timeout!: ReturnType<typeof setTimeout>;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    timeout = setTimeout(settle, milliseconds);
    signal.addEventListener("abort", settle, { once: true });
    dispose = settle;
  });
  return { promise, dispose: () => dispose() };
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return createDisposableWait(milliseconds, signal).promise;
}

type ActiveLane = {
  name: "illustration" | "chronicle" | "asset" | "system-archive" | "authoring" | "authoring-cleanup" | "cast-discovery" | "cast-flesh-out" | "activity-maintenance";
  active: Set<Promise<boolean>>;
  nextEligibleAt: number;
  pollAfterWork?: boolean;
  intervalMs?: number;
  run(): Promise<boolean>;
};

function safeSystemArchiveErrorCode(error: unknown): string {
  const value = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  const parsed = archiveErrorCodeSchema.safeParse(value);
  return parsed.success ? parsed.data : "archive-operation-failed";
}

function safeSystemArchiveDiagnostic(error: unknown): string | undefined {
  const value = typeof error === "object" && error !== null && "diagnostic" in error
    ? (error as { diagnostic?: unknown }).diagnostic
    : undefined;
  return typeof value === "string" && /^System Archive [A-Za-z .-]{1,160}$/u.test(value)
    ? value
    : undefined;
}

function defaultOptionalLanes(
  pool: DatabasePool,
  config: RuntimeConfig,
  workerId: string,
  illustration: IllustrationWorkerApplication,
  generationIllustration: IllustrationApplication | undefined,
  memory: MemoryWorkerApplication,
  maintenance: PrivateAssetMaintenanceComposition,
  illustrationPublication: PrivateIllustrationAssetPublicationComposition,
  systemArchive: ProductionSystemArchiveWorkerLane | undefined,
  authoring: AuthoringWorkerApplication | undefined,
  signal: AbortSignal,
): WorkerOptionalLanes {
  const referencePhotos = createReferencePhotoReader((request) => illustrationPublication.readOriginalAsset(request));
  return {
    activityMaintenance: createActivityComposition(pool).maintenance.tick,
    illustration: async () => {
      const request = { workerId, leaseSeconds: config.workerLeaseSeconds };
      if (generationIllustration
        && await reconcileNextAcceptedStreamingIllustration(pool, generationIllustration.generation)) return true;
      const recovered = await illustrationPublication.coordinator.recoverNextFinalization(request);
      if (recovered.outcome !== "noop") return true;
      if (await illustration.runPromptHandler(request)) return true;
      if (await illustration.runResolutionHandler(request)) return true;
      return runImageJob(pool, workerId, config.workerLeaseSeconds, {
        imageProvider: illustration,
        promptRefinement: illustration,
        artifactDownload: illustration,
        costs: { recordIllustrationCost: async () => null },
        referencePhotos
      }, illustrationPublication.coordinator);
    },
    chronicle: () => memory.runNextChronicle({
      workerId,
      leaseSeconds: config.workerLeaseSeconds,
      retrieval: { batchLimit: 100 }
    }),
    asset: async () => {
      const result = await maintenance.scheduler.tick({
        workerId,
        leaseSeconds: config.workerLeaseSeconds,
        signal
      });
      return result.completed > 0;
    },
    ...(systemArchive === undefined ? {} : { systemArchive: systemArchive.runNext }),
    ...(authoring === undefined || typeof authoring.cleanup !== "function" ? {} : {
      authoringCleanup: async () => (await authoring.cleanup()) > 0
    }),
    ...(authoring === undefined || config.aiAuthoringJobsEnabled !== true ? {} : {
      authoring: () => authoring.runNext({
        workerId,
        leaseSeconds: config.workerLeaseSeconds,
        ...(config.aiStorySourceAuthoringEnabled === false ? { allowedKinds: ["world_concept", "character"] as const } : {})
      })
    }),
  };
}

function lanePromises(
  activeGeneration: ReadonlySet<Promise<boolean>>,
  lanes: readonly ActiveLane[]
): Promise<boolean>[] {
  return [
    ...activeGeneration,
    ...lanes.flatMap((lane) => [...lane.active])
  ];
}

function laneWaitMilliseconds(
  pollIntervalMs: number,
  generationNextEligibleAt: number,
  lanes: readonly ActiveLane[]
): number {
  const now = Date.now();
  const eligibleTimes = [generationNextEligibleAt, ...lanes.map((lane) => lane.nextEligibleAt)]
    .filter((eligibleAt) => eligibleAt > now);
  if (eligibleTimes.length === 0) return pollIntervalMs;
  return Math.max(1, Math.min(pollIntervalMs, Math.min(...eligibleTimes) - now));
}

export async function runWorker(
  pool: DatabasePool,
  config: RuntimeConfig,
  signal: AbortSignal,
  { generation, illustration, generationIllustration, memory, authoring, castDiscovery, castFleshOut, cancellationSignal, optionalLanes: injectedOptionalLanes }: WorkerDependencies
): Promise<void> {
  const workerId = `${hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  logger.info({ event: "worker_started", workerId });

  let maintenance: PrivateAssetMaintenanceComposition | undefined;
  let illustrationPublication: PrivateIllustrationAssetPublicationComposition | undefined;
  let systemArchive: ProductionSystemArchiveWorkerLane | undefined;
  try {
    maintenance = injectedOptionalLanes
      ? undefined
      : await createPrivateAssetMaintenanceComposition(pool, {
        archiveRoot: config.archiveStorageRoot,
        assetRoot: config.assetStorageRoot
      });
    illustrationPublication = injectedOptionalLanes
      ? undefined
      : await createPrivateIllustrationAssetPublicationComposition(
        pool,
        { archiveRoot: config.archiveStorageRoot, assetRoot: config.assetStorageRoot },
        { downloadArtifact: (input) => illustration.downloadArtifact(input) }
      );
    systemArchive = injectedOptionalLanes || config.systemArchiveEnabled !== true
      ? undefined
      : await createProductionSystemArchiveWorkerLane({ pool, config, workerId });
  } catch (error) {
    await Promise.allSettled([
      systemArchive?.close(),
      illustrationPublication?.close(),
      maintenance?.close()
    ]);
    throw error;
  }
  const activeGeneration = new Set<Promise<boolean>>();
  let generationNextEligibleAt = 0;
  const configuredOptionalLanes = injectedOptionalLanes ?? defaultOptionalLanes(
    pool,
    config,
    workerId,
    illustration,
    generationIllustration,
    memory,
    maintenance!,
    illustrationPublication!,
    systemArchive,
    authoring,
    cancellationSignal ?? signal,
  );
  const { authoring: configuredAuthoring, castDiscovery: configuredCastDiscovery, castFleshOut: configuredFleshOut, ...baseLanes } = configuredOptionalLanes;
  const castRun = configuredCastDiscovery ?? (castDiscovery ? () => castDiscovery.runNext(workerId) : undefined);
  const fleshOutRun = configuredFleshOut ?? (castFleshOut ? () => castFleshOut.runNext(workerId) : undefined);
  const optionalLanes: WorkerOptionalLanes = { ...baseLanes,
    ...(config.castEditingEnabled === true && fleshOutRun ? { castFleshOut: fleshOutRun } : {}),
    ...(config.aiAuthoringJobsEnabled === true && configuredAuthoring ? { authoring: configuredAuthoring } : {}),
    ...(config.castDiscoveryEnabled === true && castRun ? { castDiscovery: castRun } : {}) };
  const lanes: ActiveLane[] = [
    ...(optionalLanes.activityMaintenance === undefined ? [] : [{ name: "activity-maintenance" as const,
      active: new Set<Promise<boolean>>(), nextEligibleAt: 0, pollAfterWork: true, intervalMs: 1000, run: optionalLanes.activityMaintenance }]),
    ...(optionalLanes.castDiscovery === undefined ? [] : [{ name: "cast-discovery" as const,
      active: new Set<Promise<boolean>>(), nextEligibleAt: 0, run: optionalLanes.castDiscovery }]),
    ...(optionalLanes.castFleshOut === undefined ? [] : [{ name: "cast-flesh-out" as const,
      active: new Set<Promise<boolean>>(), nextEligibleAt: 0, run: optionalLanes.castFleshOut }]),
    { name: "illustration", active: new Set(), nextEligibleAt: 0, run: optionalLanes.illustration },
    { name: "chronicle", active: new Set(), nextEligibleAt: 0, run: optionalLanes.chronicle },
    { name: "asset", active: new Set(), nextEligibleAt: 0, run: optionalLanes.asset },
    ...(optionalLanes.systemArchive === undefined ? [] : [{
      name: "system-archive" as const,
      active: new Set<Promise<boolean>>(),
      nextEligibleAt: 0,
      run: optionalLanes.systemArchive,
    }]),
    ...(optionalLanes.authoring === undefined ? [] : [{
      name: "authoring" as const,
      active: new Set<Promise<boolean>>(),
      nextEligibleAt: 0,
      run: optionalLanes.authoring,
    }]),
    ...(optionalLanes.authoringCleanup === undefined ? [] : [{
      name: "authoring-cleanup" as const,
      active: new Set<Promise<boolean>>(),
      nextEligibleAt: 0,
      pollAfterWork: true,
      run: optionalLanes.authoringCleanup,
    }]),
  ];

  try {
    while (!signal.aborted) {
    const now = Date.now();

    // Generation is visited once per rotation and receives at most one claim
    // attempt for each slot that was free at the start of this visit.
    if (now >= generationNextEligibleAt) {
      const freeGenerationSlots = Math.max(
        0,
        config.workerGenerationConcurrency - activeGeneration.size
      );
      for (let slot = 0; slot < freeGenerationSlots && !signal.aborted; slot += 1) {
        try {
          const started = await startNextGeneration(
            generation,
            workerId,
            config.workerLeaseSeconds
          );
          if (!started) {
            generationNextEligibleAt = Date.now() + config.workerPollIntervalMs;
            break;
          }
          generationNextEligibleAt = 0;
          let tracked!: Promise<boolean>;
          tracked = started.execution
            .catch(() => {
              logGenerationWorkerFailure({
                event: "worker_generation_error",
                workerId,
                generationJobId: started.jobId,
                campaignId: started.campaignId,
                jobAttempt: started.jobAttempt,
                errorCode: "generation_execution_error"
              });
              return false;
            })
            .finally(() => {
              activeGeneration.delete(tracked);
              generationNextEligibleAt = 0;
            });
          activeGeneration.add(tracked);
        } catch {
          generationNextEligibleAt = Date.now() + config.workerPollIntervalMs;
          logGenerationWorkerFailure({
            event: "worker_generation_claim_error",
            workerId,
            errorCode: "generation_claim_error"
          });
          break;
        }
      }
    }

    // Each optional lane is independently bounded at one active promise. A
    // lane that finds no work waits for the poll interval. Cleanup also waits
    // after productive work so a full bounded cleanup batch cannot become a
    // continuous backlog-draining loop.
    for (const lane of lanes) {
      if (signal.aborted || lane.active.size > 0 || Date.now() < lane.nextEligibleAt) continue;
      let tracked!: Promise<boolean>;
      tracked = Promise.resolve()
        .then(() => lane.run())
        .then((worked) => {
          lane.nextEligibleAt = worked && !lane.pollAfterWork
            ? 0
            : Date.now() + (lane.intervalMs ?? config.workerPollIntervalMs);
          return worked;
        })
        .catch((error) => {
          lane.nextEligibleAt = Date.now() + (lane.intervalMs ?? config.workerPollIntervalMs);
          logger.error({
            event: `worker_${lane.name}_error`,
            workerId,
            ...(lane.name === "system-archive"
              ? (() => {
                const diagnostic = safeSystemArchiveDiagnostic(error);
                return {
                  errorCode: safeSystemArchiveErrorCode(error),
                  ...(diagnostic === undefined ? {} : { diagnostic }),
                };
              })()
              : lane.name === "activity-maintenance"
                ? { errorCode: "activity-maintenance-failed" }
              : lane.name === "cast-discovery"
                ? { errorCode: "cast-discovery-failed", message: "Character discovery failed." }
              : lane.name === "cast-flesh-out"
                ? { errorCode: "cast-flesh-out-failed", message: "Automatic Flesh out failed." }
              : lane.name === "authoring" || lane.name === "authoring-cleanup"
                ? { errorCode: "authoring-execution-failed", message: "Authoring job execution failed." }
                : { message: error instanceof Error ? error.message : String(error) })
          });
          return false;
        })
        .finally(() => { lane.active.delete(tracked); });
      lane.active.add(tracked);
    }

    if (signal.aborted) break;
    const active = lanePromises(activeGeneration, lanes);
    const waitMilliseconds = laneWaitMilliseconds(
      config.workerPollIntervalMs,
      generationNextEligibleAt,
      lanes
    );
    if (active.length === 0) {
      await wait(waitMilliseconds, signal);
    } else {
      const pollWait = createDisposableWait(waitMilliseconds, signal);
      try {
        await Promise.race([
          ...active,
          pollWait.promise.then(() => false)
        ]);
      } finally {
        pollWait.dispose();
      }
      // A lane may complete synchronously (for example, a local queue scan or
      // deterministic provider double). Yield one macrotask so timers, abort,
      // and other replicas are not starved by an all-microtask refill loop.
      if (!signal.aborted) await wait(0, signal);
    }
    }

    const draining = lanePromises(activeGeneration, lanes);
    if (draining.length > 0) {
      logger.info({
        event: "worker_draining_jobs",
        workerId,
        generationJobs: activeGeneration.size,
        illustrationJobs: lanes.find((lane) => lane.name === "illustration")?.active.size ?? 0,
        chronicleJobs: lanes.find((lane) => lane.name === "chronicle")?.active.size ?? 0,
        assetJobs: lanes.find((lane) => lane.name === "asset")?.active.size ?? 0,
        castDiscoveryJobs: lanes.find((lane) => lane.name === "cast-discovery")?.active.size ?? 0,
        castFleshOutJobs: lanes.find((lane) => lane.name === "cast-flesh-out")?.active.size ?? 0,
        systemArchiveJobs: lanes.find((lane) => lane.name === "system-archive")?.active.size ?? 0,
        authoringJobs: lanes.find((lane) => lane.name === "authoring")?.active.size ?? 0,
      });
      await Promise.allSettled(draining);
    }
  } finally {
    const closeTasks = [
      () => illustrationPublication?.close(),
      () => maintenance?.close(),
      () => systemArchive?.close(),
    ];
    const closed = await Promise.allSettled(closeTasks.map(async (close) => close()));
    logger.info({ event: "worker_stopped", workerId });
    const failures = closed.flatMap((result, index) => result.status === "rejected"
      ? [index === 2
        ? Object.assign(new Error("System Archive worker shutdown failed."), {
          code: "archive-operation-failed",
        })
        : result.reason]
      : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Worker resource shutdown failed.");
  }
}
