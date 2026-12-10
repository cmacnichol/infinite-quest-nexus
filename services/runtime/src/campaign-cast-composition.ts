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
import { createCastFleshOut } from "./cast-flesh-out.js";
import { createSceneSuggestions } from "./cast-scene-suggestions.js";

export function createApiCampaignCastApplication(pool: DatabasePool, config: Pick<RuntimeConfig, "castLifecycleEnabled" | "castPresetsEnabled" | "castEditingEnabled" | "castDiscoveryEnabled" | "castBackfillEnabled" | "castAutoMatchEnabled" | "castContextEnabled" | "storyMemoryCapability">,
  providers?: Pick<ApiGenerationProviderCollaborators, "execution" | "resolution" | "prepareCastDiscoveryExecution" | "resolveCastTrackingExecution" | "authoringTextPlans">) {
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
        let provider = await providers.resolveCastTrackingExecution?.({ ownerUserId: scope.ownerUserId, campaignId: scope.campaignId }) ?? null;
        if (!provider) {
          const campaign = (await pool.query("SELECT text_provider_profile_id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
          const resolution = await providers.resolution.resolveDirect({ ownerUserId: scope.ownerUserId, providerRole: "text",
            ...(campaign?.text_provider_profile_id ? { selectedProviderProfileId: campaign.text_provider_profile_id } : {}) });
          if (resolution.status !== "resolved") throw new CampaignCastError("cast_discovery_unavailable");
          provider = await providers.execution.text({ ownerUserId: scope.ownerUserId }, resolution.providerProfileId, "text", resolution.model);
        }
        execution = await providers.prepareCastDiscoveryExecution({ ownerUserId: scope.ownerUserId, campaignId: scope.campaignId, execution: provider });
      } catch { throw new CampaignCastError("cast_discovery_unavailable"); }
      // Recheck all guards after metadata I/O, including races with corrections and other retries.
      return jobs.retryFailed(scope, id, request, execution);
    }
  }, createApiCastBackfillApplication(pool, config, providers), { ...createCastFleshOut(repository, providers), sceneSuggestions: createSceneSuggestions(repository, providers) });
}

export function createWorkerCampaignCastApplication(pool: DatabasePool, config: Pick<RuntimeConfig, "castPresetsEnabled" | "castDiscoveryEnabled" | "castBackfillEnabled" | "castAutoMatchEnabled" | "castContextEnabled" | "storyMemoryCapability">,
  executor: PreparedAuthoringTextExecutor): CastDiscoveryWorkerApplication {
  const repository = createCastDiscoveryJobRepository(pool, () => config.castDiscoveryEnabled === true, () => config.castBackfillEnabled === true, () => config.castPresetsEnabled === true);
  const extractor = createCastDiscoveryExtractor({ executor,
    readTrackingConcurrency: async (ownerUserId, providerProfileId) => (await pool.query<{ limit: unknown }>(
      "SELECT configuration->'trackingConcurrency' AS limit FROM provider_profiles WHERE id=$1 AND owner_user_id=$2", [providerProfileId, ownerUserId])).rows[0]?.limit ?? null });
  const scans = createCastBackfillRepository(pool, () => config.castDiscoveryEnabled === true && config.castBackfillEnabled === true);
  return { async runNext(workerId) {
    if (config.castDiscoveryEnabled !== true) return false;
    await scans.scheduleNext();
    const status = await runCastDiscoveryOnce({ workerId, repository, extractor });
    if (["failed", "checkpoint_failed", "publication_failed"].includes(status)) {
      logger.warn({ event: "cast_discovery_deferred", workerId, status });
    }
    return status === "complete" || status === "next_chunk";
  } };
}
