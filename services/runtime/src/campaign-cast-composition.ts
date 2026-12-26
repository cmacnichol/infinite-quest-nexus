import { prepareCastTracking, readCastTrackingDefault, resolveInheritedTrackingExecution, type CastTrackingCollaborators } from "./cast-tracking-provider.js";
import { createCampaignCastApplication, CampaignCastError } from "../../../packages/application/src/campaign-cast/index.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import { createPostgresCampaignCastRepository } from "../../../packages/database/src/campaign-cast-repository.js";
import { readPointOfViewSelection } from "../../../packages/database/src/point-of-view-repository.js";
import { withTransaction, type DatabasePool } from "../../../packages/database/src/pool.js";
import type { RuntimeConfig } from "../../../packages/database/src/config.js";
import { runCastDiscoveryOnce, type CastDiscoveryWorkerApplication } from "../../../packages/application/src/campaign-cast/discovery.js";
import { createCastDiscoveryJobRepository } from "../../../packages/database/src/campaign-cast-job-repository.js";
import { createCastDiscoveryExtractor } from "./campaign-cast-discovery-adapter.js";
import type { PreparedAuthoringTextExecutor } from "./authoring-text-execution-preparation.js";
import { logger } from "../../../packages/logger/src/index.js";
import { createCastBackfillRepository } from "../../../packages/database/src/campaign-cast-backfill-repository.js";
import { createApiCastBackfillApplication } from "./campaign-cast-backfill-composition.js";
import { createCastAutoScanRepository } from "../../../packages/database/src/campaign-cast-auto-scan-repository.js";
import { createTextModelCheckRepository } from "../../../packages/database/src/text-model-check-repository.js";
import { castTrackingLogFields, castTrackingUnavailable, withLease } from "./cast-model-verification.js";
import { createCastFleshOut } from "./cast-flesh-out.js";
import { createSceneSuggestions } from "./cast-scene-suggestions.js";

export function createApiCampaignCastApplication(pool: DatabasePool, config: Pick<RuntimeConfig, "castLifecycleEnabled" | "castPresetsEnabled" | "castEditingEnabled" | "castDiscoveryEnabled" | "castBackfillEnabled" | "castAutoMatchEnabled" | "castContextEnabled" | "storyMemoryCapability">,
  providers?: Pick<ApiGenerationProviderCollaborators, "execution" | "resolution" | keyof CastTrackingCollaborators | "authoringTextPlans" | "resolveAuxiliaryText">) {
  const jobs = createCastDiscoveryJobRepository(pool, () => config.castEditingEnabled === true && config.castDiscoveryEnabled === true);
  const repository = createPostgresCampaignCastRepository(pool, {
    lifecycleEnabled: config.castLifecycleEnabled === true, castPresetsEnabled: config.castPresetsEnabled === true, editingEnabled: config.castEditingEnabled === true, discoveryEnabled: config.castDiscoveryEnabled === true, backfillEnabled: config.castBackfillEnabled === true, castAutoMatchEnabled: config.castAutoMatchEnabled === true, castContextEnabled: config.castContextEnabled === true, storyMemoryCapability: config.storyMemoryCapability ?? null });
  return createCampaignCastApplication({ ...repository,
    pointOfViewSelection: (scope) => withTransaction(pool, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      return readPointOfViewSelection(client, scope, { castEditingEnabled: config.castEditingEnabled === true, castContextEnabled: config.castContextEnabled === true,
        storyMemoryCapability: config.storyMemoryCapability ?? null });
    })
  }, {
    dismissFailed: (scope) => jobs.dismissFailed(scope),
    async trackingDefault(scope, modelCheck) {
      if (config.castEditingEnabled !== true || config.castDiscoveryEnabled !== true || !providers) throw new CampaignCastError("cast_discovery_disabled");
      if (!(await pool.query("SELECT 1 FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rowCount) throw new CampaignCastError("cast_not_found");
      return readCastTrackingDefault(providers, scope, modelCheck);
    },
    async retryFailed(scope, id, request) {
      try { return await jobs.retryFailed(scope, id, request); }
      catch (error) {
        if (!(error instanceof CampaignCastError) || error.code !== "cast_discovery_admission_required") throw error;
      }
      // The first transaction validated authorization, source, and request, then rolled back.
      // Provider metadata/preparation must never hold that transaction's connection.
      if (!providers?.prepareCastDiscoveryExecution) throw new CampaignCastError("cast_discovery_unavailable");
      let execution;
      try {
        execution = await prepareCastTracking(providers, { ...scope, modelCheck: "recheck", async story() {
          const campaign = (await pool.query("SELECT text_provider_profile_id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
          if (!campaign) throw new CampaignCastError("cast_not_found");
          return resolveInheritedTrackingExecution(providers, scope.ownerUserId, campaign.text_provider_profile_id);
        } });
      } catch (error) {
        if (error instanceof CampaignCastError && error.code === "cast_not_found") throw error;
        const unavailable = castTrackingUnavailable(error);
        logger.warn({ event: "cast_retry_unavailable", campaignId: scope.campaignId, ...castTrackingLogFields(unavailable) });
        throw unavailable;
      }
      // Recheck all guards after metadata I/O, including races with corrections and other retries.
      return jobs.retryFailed(scope, id, request, execution);
    }
  }, createApiCastBackfillApplication(pool, config, providers), { ...createCastFleshOut(repository, providers), sceneSuggestions: createSceneSuggestions(repository, providers) });
}

type AutomaticScanProviders = Pick<ApiGenerationProviderCollaborators, "execution" | "resolution" | keyof CastTrackingCollaborators>;
const AUTOMATIC_SCAN_LEASE_SECONDS = 60;
/** An idle worker looks for unread turns this often. */
const AUTOMATIC_SCAN_LOOK_MS = 10_000;

/** Starts the scan of turns nobody read, for one campaign at a time. Checks the model first when nobody has checked it yet. */
export function createAutomaticScanStarter(repository: ReturnType<typeof createCastAutoScanRepository>, pool: DatabasePool, providers: AutomaticScanProviders, now: () => number = Date.now) {
  let nextLook = 0;
  return async (): Promise<boolean> => {
    if (now() < nextLook || !providers.prepareCastDiscoveryExecution) return false;
    const claim = await repository.claim(AUTOMATIC_SCAN_LEASE_SECONDS);
    if (!claim) { nextLook = now() + AUTOMATIC_SCAN_LOOK_MS; return false; }
    const { scope } = claim;
    try {
      const execution = await withLease(() => repository.renew(claim, AUTOMATIC_SCAN_LEASE_SECONDS), () => prepareCastTracking(providers, { ...scope, modelCheck: claim.asked ? "recheck" : "check",
        story: async () => resolveInheritedTrackingExecution(providers, scope.ownerUserId,
          (await pool.query("SELECT text_provider_profile_id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0]?.text_provider_profile_id ?? null) }));
      if (await repository.start(claim, execution)) logger.info({ event: "cast_automatic_scan_started", campaignId: scope.campaignId });
    } catch (error) {
      const unavailable = castTrackingUnavailable(error);
      // A reason that lasts is logged once, not on every attempt.
      if (await repository.block(claim, unavailable.problem)) logger.warn({ event: "cast_automatic_scan_blocked", campaignId: scope.campaignId, ...castTrackingLogFields(unavailable) });
    }
    return true;
  };
}

export function createWorkerCampaignCastApplication(pool: DatabasePool, config: Pick<RuntimeConfig, "castPresetsEnabled" | "castDiscoveryEnabled" | "castBackfillEnabled" | "castAutoMatchEnabled" | "castContextEnabled" | "storyMemoryCapability">,
  executor: PreparedAuthoringTextExecutor,
  /** Absent: earlier turns are read only when a player starts a scan. */
  providers?: AutomaticScanProviders): CastDiscoveryWorkerApplication {
  const repository = createCastDiscoveryJobRepository(pool, () => config.castDiscoveryEnabled === true, () => config.castBackfillEnabled === true, () => config.castPresetsEnabled === true);
  const modelChecks = createTextModelCheckRepository(pool), extractor = createCastDiscoveryExtractor({ executor,
    countRunaway: (ownerUserId, providerProfileId, model) => modelChecks.countRunaway({ ownerUserId, providerProfileId, operation: "cast_discovery" }, model),
    readTrackingConcurrency: async (ownerUserId, providerProfileId) => (await pool.query<{ limit: unknown }>(
      "SELECT configuration->'trackingConcurrency' AS limit FROM provider_profiles WHERE id=$1 AND owner_user_id=$2", [providerProfileId, ownerUserId])).rows[0]?.limit ?? null });
  const scans = createCastBackfillRepository(pool, () => config.castDiscoveryEnabled === true && config.castBackfillEnabled === true);
  const startAutomaticScan = providers ? createAutomaticScanStarter(createCastAutoScanRepository(pool, () => config.castDiscoveryEnabled === true,
    () => config.castBackfillEnabled === true), pool, providers) : null;
  return { async runNext(workerId) {
    if (config.castDiscoveryEnabled !== true) return false;
    await scans.scheduleNext();
    const status = await runCastDiscoveryOnce({ workerId, repository, extractor, refused: (claim, issues) => logger.warn({ event: "cast_discovery_answer_refused",
      workerId, jobId: claim.id, campaignId: claim.scope.campaignId, turnNumber: claim.source.turnNumber, claimAttempt: claim.attempt,
      model: claim.execution.plan.candidates[0]?.modelId, issues }) });
    if (["failed", "checkpoint_failed", "publication_failed"].includes(status)) {
      logger.warn({ event: "cast_discovery_deferred", workerId, status });
    }
    if (status === "idle" && startAutomaticScan) return startAutomaticScan();
    return status === "complete" || status === "next_chunk";
  } };
}
