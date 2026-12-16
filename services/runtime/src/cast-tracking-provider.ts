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

/** Inheriting Story permits the owner's default only when the campaign has no named text profile. */
export async function resolveInheritedTrackingExecution(
  providers: Pick<ApiGenerationProviderCollaborators, "resolution" | "execution">, ownerUserId: string, selected: string | null
) {
  const resolution = await providers.resolution.resolveDirect({ ownerUserId, providerRole: "text",
    ...(selected ? { selectedProviderProfileId: selected } : {}) });
  if (resolution.status !== "resolved" || (selected && resolution.providerProfileId !== selected)) throw unavailable();
  return providers.execution.text({ ownerUserId }, resolution.providerProfileId, "text", resolution.model);
}
