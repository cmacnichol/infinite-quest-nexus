import type { StoryTurnInputMode } from "@infinite-quest/client-core";
import type { CampaignSummary, ProviderListResponse, StoryLengthProfile, TurnInputModeSource } from "@infinite-quest/contracts";

export interface PreparedStoryTurnSubmission {
  readonly action: string;
  readonly requestedInputMode: StoryTurnInputMode;
  readonly resolvedInputMode: "action" | "scene";
  readonly inputModeSource: TurnInputModeSource;
  readonly storyLengthProfileOverride?: StoryLengthProfile;
}

export function prepareTurnSubmission(
  action: string,
  requestedInputMode: StoryTurnInputMode,
  storyLengthProfileOverride: StoryLengthProfile | null = null,
  inputModeSource: TurnInputModeSource = "explicit"
): PreparedStoryTurnSubmission {
  return {
    action,
    requestedInputMode,
    resolvedInputMode: requestedInputMode === "scene" ? "scene" : "action",
    inputModeSource,
    ...(storyLengthProfileOverride ? { storyLengthProfileOverride } : {})
  };
}

export function canResolveStoryTextProvider(campaign: CampaignSummary | null, providers: readonly ProviderListResponse["providers"][number][]): boolean {
  if (campaign === null) return false;
  const usable = (providers as readonly (ProviderListResponse["providers"][number] & { enabled?: unknown; isDefault?: unknown })[])
    .filter((provider) => provider.providerRole === "text" && provider.enabled === true);
  if (campaign.textProviderProfileId !== null) return usable.some((provider) => provider.id === campaign.textProviderProfileId);
  return usable.length === 1 || usable.some((provider) => provider.isDefault === true);
}
