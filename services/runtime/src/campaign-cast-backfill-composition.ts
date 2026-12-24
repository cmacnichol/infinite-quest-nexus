import { resolveInheritedTrackingExecution } from "./cast-tracking-provider.js";
import { castScopeSchema, castBackfillRequestSchema } from "../../../packages/contracts/src/index.js";
import { CampaignCastError, type CastBackfillApplication } from "../../../packages/application/src/campaign-cast/index.js";
import { createCastBackfillRepository } from "../../../packages/database/src/campaign-cast-backfill-repository.js";
import { createCastAutoScanRepository } from "../../../packages/database/src/campaign-cast-auto-scan-repository.js";
import { logger } from "../../../packages/logger/src/index.js";
import { castTrackingLogFields, castTrackingUnavailable } from "./cast-model-verification.js";
import type { DatabasePool } from "../../../packages/database/src/pool.js";
import type { RuntimeConfig } from "../../../packages/database/src/config.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import { resolveCharacterTracking } from "../../../packages/contracts/src/campaign-character-settings.js";

export function createApiCastBackfillApplication(pool: DatabasePool,
  config: Pick<RuntimeConfig, "castEditingEnabled" | "castDiscoveryEnabled" | "castBackfillEnabled" | "castAutoMatchEnabled" | "castContextEnabled">,
  providers?: Pick<ApiGenerationProviderCollaborators, "execution" | "resolution" | "prepareCastDiscoveryExecution" | "resolveCastTrackingExecution">): CastBackfillApplication {
  const enabled = () => config.castEditingEnabled === true && config.castDiscoveryEnabled === true && config.castBackfillEnabled === true;
  const repository = createCastBackfillRepository(pool, enabled);
  const automatic = createCastAutoScanRepository(pool, enabled, enabled);
  /** `providerProfileId`: the profile this scan names. Absent: the campaign's tracking provider, else its story text provider. */
  async function prepare(rawScope: Parameters<CastBackfillApplication["preview"]>[0], providerProfileId?: string) {
    const scope = castScopeSchema.parse(rawScope);
    if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
    const campaign = (await pool.query("SELECT text_provider_profile_id,character_tracking FROM campaigns WHERE id=$1 AND owner_user_id=$2", [scope.campaignId, scope.ownerUserId])).rows[0];
    if (!campaign) throw new CampaignCastError("cast_not_found");
    if (!resolveCharacterTracking({ castEditingEnabled: config.castEditingEnabled === true, castDiscoveryEnabled: config.castDiscoveryEnabled === true,
      castAutoMatchEnabled: config.castAutoMatchEnabled === true, castContextEnabled: config.castContextEnabled === true }, campaign.character_tracking).discovery) {
      throw new CampaignCastError("campaign_tracking_off");
    }
    if (!providers?.prepareCastDiscoveryExecution) throw new CampaignCastError("cast_discovery_unavailable");
    // One answer for a profile that is missing, another owner's, not a text profile or disabled.
    if (providerProfileId && !(await pool.query("SELECT 1 FROM provider_profiles WHERE id=$1 AND owner_user_id=$2 AND provider_role='text' AND enabled",
      [providerProfileId, scope.ownerUserId])).rowCount) throw new CampaignCastError("cast_invalid_request");
    try {
      let execution = await providers.resolveCastTrackingExecution?.({ ownerUserId: scope.ownerUserId, campaignId: scope.campaignId,
        ...(providerProfileId ? { providerProfileId } : {}) }) ?? null;
      if (!execution) {
        if (providerProfileId) throw new Error("Provider unavailable");
        execution = await resolveInheritedTrackingExecution(providers, scope.ownerUserId, campaign.text_provider_profile_id);
      }
      return await providers.prepareCastDiscoveryExecution({ ownerUserId: scope.ownerUserId, campaignId: scope.campaignId, execution, modelCheck: "recheck" });
    } catch (error) {
      const unavailable = castTrackingUnavailable(error);
      logger.warn({ event: "cast_scan_unavailable", campaignId: scope.campaignId, ...castTrackingLogFields(unavailable) });
      throw unavailable;
    }
  }
  return {
    get enabled() { return enabled(); },
    async preview(scope, rawRequest) {
      const request = castBackfillRequestSchema.parse(rawRequest);
      return repository.preview(scope, request, await prepare(scope, request.providerProfileId));
    },
    async start(scope, rawRequest) {
      const request = castBackfillRequestSchema.parse(rawRequest);
      if (!enabled()) throw new CampaignCastError("cast_discovery_disabled");
      const replay = await repository.replayStart(scope, request);
      if (replay) return replay;
      return repository.start(scope, request, await prepare(scope, request.providerProfileId));
    },
    automatic: automatic.read, requestAutomatic: automatic.request,
    latest: repository.latest, get: repository.get, control: repository.control, retry: repository.retry, retryFailed: repository.retryFailed
  };
}
