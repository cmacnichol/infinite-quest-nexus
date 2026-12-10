export const TRACKING_PROVIDER_FIELD_LABEL = "Tracking provider";
export const TRACKING_PROVIDER_STORY_LABEL = "Story provider";
export const TRACKING_PROVIDER_HELP = "Tracks characters in new turns and in scans of earlier turns. Story provider uses the same provider as the story.";
export const TRACKING_PROVIDER_UNAVAILABLE_WARNING = "This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it.";
/** The provider types that can track characters. The server's rule is in `prepareCastDiscoveryExecution`; keep the two in step. */
export const TRACKING_PROVIDER_TYPES: readonly string[] = Object.freeze(["openrouter", "openai_compatible"]);

export type TrackingProviderChoice = { id: string; name: string; providerRole?: string; providerType: string; enabled?: boolean };
export type TrackingProviderView = {
  /** "" is the story provider. */
  value: string;
  options: { value: string; label: string; disabled: boolean }[];
  /** Set when the saved provider cannot track characters now. */
  warning: string | null;
};

/** A profile without a role is a text profile, as the apps treat it elsewhere. */
function canTrack(provider: TrackingProviderChoice): boolean {
  return (provider.providerRole ?? "text") === "text" && provider.enabled !== false && TRACKING_PROVIDER_TYPES.includes(provider.providerType);
}

/**
 * The Tracking provider select: the story provider first, then the profiles that can track characters, by name.
 * A saved provider that cannot be used stays in the list, selected and disabled, because the server does not
 * replace it with another one.
 */
export function trackingProviderView(providers: readonly TrackingProviderChoice[], current: string | null): TrackingProviderView {
  const options = [{ value: "", label: TRACKING_PROVIDER_STORY_LABEL, disabled: false },
    ...providers.filter(canTrack).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map(provider => ({ value: provider.id, label: provider.name, disabled: false }))];
  if (!current || options.some(option => option.value === current)) return { value: current ?? "", options, warning: null };
  const saved = providers.find(provider => provider.id === current);
  return { value: current, options: [...options, { value: current, label: `${saved?.name ?? "Unknown provider"} (unavailable)`, disabled: true }],
    warning: TRACKING_PROVIDER_UNAVAILABLE_WARNING };
}
