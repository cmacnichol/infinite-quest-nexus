import type { CastDiscoveryExecution, CastStoryFallback, CastTrackingExecution } from "../../../packages/application/src/campaign-cast/discovery.js";
import type { CampaignTrackingDefault } from "../../../packages/contracts/src/campaign-cast-automatic.js";
import { logger } from "../../../packages/logger/src/index.js";
import type { ResolveAuxiliaryText, ResolvedAuxiliaryText } from "./auxiliary-text.js";
import { castTrackingLogFields, castTrackingUnavailable, type CastModelCheckMode } from "./cast-model-verification.js";
import type { ApiGenerationProviderCollaborators } from "./provider-application-composition.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";

export type CastTrackingProviderPorts = Readonly<{
  readCampaignTrackingProfileId(ownerUserId: string, campaignId: string): Promise<string | null>;
  resolveDirect(request: { ownerUserId: string; providerRole: "text"; selectedProviderProfileId: string }):
    Promise<{ status: string; providerProfileId?: string; model?: string }>;
  loadTextExecution(ownerUserId: string, providerProfileId: string, model?: string): Promise<RuntimeTextExecution>;
}>;
export type ResolveCastTrackingExecution =
  (input: { ownerUserId: string; campaignId: string; providerProfileId?: string }) => Promise<RuntimeTextExecution | null>;

type CampaignScope = Readonly<{ ownerUserId: string; campaignId: string }>;
/** The Auxiliary model that a campaign on the default asks first. Null: the campaign chose its story model, or there is no Auxiliary model to use. */
export type ResolveCastTrackingAuxiliary = (scope: CampaignScope) => Promise<ResolvedAuxiliaryText["auxiliary"]>;
/** `modelCheck` absent: only what is known about the model is used, and nothing is sent. */
export type CastDiscoveryPreparation = { ownerUserId: string; campaignId: string; execution: RuntimeTextExecution; modelCheck?: CastModelCheckMode };
export type CastTrackingCollaborators = Readonly<{
  prepareCastDiscoveryExecution?(input: CastDiscoveryPreparation): Promise<CastDiscoveryExecution>;
  /** Null: the campaign names no tracking provider. Throws when it names one that cannot be used. */
  resolveCastTrackingExecution?: ResolveCastTrackingExecution;
  resolveCastTrackingAuxiliary?: ResolveCastTrackingAuxiliary;
}>;

const unavailable = () => Object.assign(new Error("Character tracking provider unavailable."), { code: "cast_tracking_provider_unavailable" as const });

/**
 * The text execution that tracks a campaign's characters: the profile the request names, else the campaign's
 * tracking provider. Null when neither is set, so the caller keeps using the story text provider.
 *
 * A named profile that cannot be used throws. It never falls back to another profile: the user chose where
 * the story text is sent. Does provider metadata I/O, so never call it inside a database transaction.
 */
export function createCastTrackingProviderResolver(ports: CastTrackingProviderPorts): ResolveCastTrackingExecution {
  return async ({ ownerUserId, campaignId, providerProfileId }) => {
    const selected = providerProfileId ?? await ports.readCampaignTrackingProfileId(ownerUserId, campaignId);
    if (!selected) return null;
    const resolution = await ports.resolveDirect({ ownerUserId, providerRole: "text", selectedProviderProfileId: selected });
    // Resolution may answer with the owner's default profile when the selected one is disabled.
    if (resolution.status !== "resolved" || resolution.providerProfileId !== selected) throw unavailable();
    return ports.loadTextExecution(ownerUserId, selected, resolution.model);
  };
}

/** A campaign's own choice of the story model keeps its text away from every Auxiliary model, so the choice is read before one is looked up. */
export function createCastTrackingAuxiliaryResolver(ports: Readonly<{
  /** `default`, `story` or null for a campaign that is not there. */
  readCampaignTrackingChoice(ownerUserId: string, campaignId: string): Promise<string | null>;
  resolveAuxiliaryText: ResolveAuxiliaryText;
}>): ResolveCastTrackingAuxiliary {
  return async scope => await ports.readCampaignTrackingChoice(scope.ownerUserId, scope.campaignId) === "default" ? (await ports.resolveAuxiliaryText(scope)).auxiliary : null;
}

/**
 * Chooses who tracks a campaign's characters and prepares the request: the profile that a character scan names, the campaign's
 * tracking provider, then the default order, in which the story model stands behind the Auxiliary model (ADR 0060).
 *
 * A named profile is never replaced. An Auxiliary model that cannot track is passed over and logged, and the story model then
 * tracks as it did before there was one. Never call it inside a database transaction.
 */
export async function prepareCastTracking(providers: CastTrackingCollaborators, input: CampaignScope & Readonly<{
  /** The profile that a character scan names. */
  providerProfileId?: string; modelCheck?: CastModelCheckMode;
  story(): Promise<RuntimeTextExecution>;
}>): Promise<CastTrackingExecution> {
  const { providerProfileId } = input, scope = { ownerUserId: input.ownerUserId, campaignId: input.campaignId };
  const modelCheck = input.modelCheck === "stored" ? undefined : input.modelCheck;
  const prepare = (execution: RuntimeTextExecution, mode: CastModelCheckMode | undefined) => providers.prepareCastDiscoveryExecution!({ ...scope, execution, ...(mode ? { modelCheck: mode } : {}) });
  const named = await providers.resolveCastTrackingExecution?.({ ...scope, ...(providerProfileId ? { providerProfileId } : {}) }) ?? null;
  if (named) return prepare(named, modelCheck);
  if (providerProfileId) throw unavailable();
  const auxiliary = await providers.resolveCastTrackingAuxiliary?.(scope) ?? null;
  if (!auxiliary) return prepare(await input.story(), modelCheck);
  /** Null when this model cannot track now. Accepting a turn does not wait for a check, so one runs beside it and a later turn uses the result. */
  const prepareOrNull = async (event: string, load: () => Promise<RuntimeTextExecution>, mode: CastModelCheckMode | undefined) => {
    let execution: RuntimeTextExecution | undefined;
    try { execution = await load(); return await prepare(execution, mode); }
    catch (error) {
      logger.warn({ event, source: auxiliary.source, reason: "cannot_track", campaignId: scope.campaignId, ...(execution ? { providerProfileId: execution.id } : {}), ...castTrackingLogFields(castTrackingUnavailable(error)) });
      if (execution && !mode) void prepare(execution, "check").catch(() => undefined);
      return null;
    }
  };
  const tracking = await prepareOrNull("auxiliary_model_unavailable", async () => auxiliary.execution, modelCheck);
  if (!tracking) return prepare(await input.story(), modelCheck);
  // Nobody asked about the story model, so a check that failed a short while ago is not repeated for it.
  const story = await prepareOrNull("cast_story_fallback_unavailable", input.story, modelCheck && "check");
  const storyFallback: CastStoryFallback | null = story && { source: auxiliary.source, execution: story };
  return { ...tracking, ...(storyFallback ? { storyFallback } : {}) };
}

/** What the default means for a campaign now, whatever the campaign chose. `recheck`: the player asks for a new check of the Auxiliary model. */
export async function readCastTrackingDefault(providers: CastTrackingCollaborators & Readonly<{ resolveAuxiliaryText: ResolveAuxiliaryText }>,
  scope: CampaignScope, modelCheck?: "recheck"): Promise<CampaignTrackingDefault> {
  const { auxiliary } = await providers.resolveAuxiliaryText(scope);
  if (!auxiliary || !providers.prepareCastDiscoveryExecution) return { auxiliary: null, problem: null };
  const { id, name, model } = auxiliary.execution, described = { providerProfileId: id, name, model };
  try {
    await providers.prepareCastDiscoveryExecution({ ...scope, execution: auxiliary.execution, ...(modelCheck ? { modelCheck } : {}) });
    return { auxiliary: described, problem: null };
  } catch (error) { return { auxiliary: described, problem: castTrackingUnavailable(error).problem }; }
}

/** Inheriting Story permits the owner's default only when the campaign has no named text profile. */
export async function resolveInheritedTrackingExecution(
  providers: Pick<ApiGenerationProviderCollaborators, "resolution" | "execution">, ownerUserId: string, selected: string | null
) {
  const resolution = await providers.resolution.resolveDirect({ ownerUserId, providerRole: "text",
    ...(selected ? { selectedProviderProfileId: selected } : {}) });
  if (resolution.status !== "resolved" || (selected && resolution.providerProfileId !== selected)) throw unavailable();
  return providers.execution.text({ ownerUserId }, resolution.providerProfileId, "text", resolution.model);
}
