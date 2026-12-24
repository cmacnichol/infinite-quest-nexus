import { CAST_TRACKING_PROBLEM_COPY, TRACKING_PROVIDER_TYPES } from "@infinite-quest/contracts";
export { TRACKING_PROVIDER_TYPES };

export const TRACKING_PROVIDER_FIELD_LABEL = "Tracking provider";
export const TRACKING_PROVIDER_STORY_LABEL = "Story provider";
export const TRACKING_PROVIDER_HELP = "Tracks characters in new turns and in scans of earlier turns. Story provider uses the same provider as the story.";
export const TRACKING_PROVIDER_UNAVAILABLE_WARNING = "This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it.";

export type TrackingProviderChoice = { id: string; name: string; providerRole?: string; providerType: string; enabled?: boolean;
  defaultModel?: string; isDefault?: boolean;
  responseFormatCapability?: { model: string; operations: readonly {
    operation: string; streaming: boolean; status: string; reason?: string | null; expiresAt?: unknown
  }[] };
};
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

function verificationWarning(provider: TrackingProviderChoice | undefined, current: (expiresAt: string) => boolean): string | null {
  if (!provider) return null;
  if (!canTrack(provider)) return TRACKING_PROVIDER_UNAVAILABLE_WARNING;
  // The server checks these models by itself before it sends the first turn. The Characters page says when a model fails.
  if (provider.providerType !== "openrouter") return null;
  const capability = provider.responseFormatCapability;
  const row = capability?.model === provider.defaultModel
    ? capability?.operations.find(item => item.operation === "cast_discovery" && !item.streaming) : undefined;
  if (!row) return null; // Older servers and preset profiles.
  if (row.reason === "missing_metadata") return "Preview a scan to check the model’s current tracking support.";
  if (row.status === "verified" && typeof row.expiresAt === "string" && current(row.expiresAt)) return null;
  const reason = row.reason === "expired" || row.status === "verified" ? "Tracking verification expired." : "Tracking is unverified.";
  return `${reason} ${CAST_TRACKING_PROBLEM_COPY.manual_check_required}`;
}

/**
 * The Tracking provider select: the story provider first, then the profiles that can track characters, by name.
 * A saved provider that cannot be used stays in the list, selected and disabled, because the server does not
 * replace it with another one.
 */
export function trackingProviderView(providers: readonly TrackingProviderChoice[], current: string | null, storyProfileId?: string | null,
  unexpired: (expiresAt: string) => boolean = () => true): TrackingProviderView {
  const options = [{ value: "", label: TRACKING_PROVIDER_STORY_LABEL, disabled: false },
    ...providers.filter(canTrack).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map(provider => ({ value: provider.id, label: provider.name, disabled: false }))];
  if (!current || options.some(option => option.value === current)) {
    const selected = current || storyProfileId;
    const profile = selected ? providers.find(provider => provider.id === selected)
      : providers.find(provider => provider.isDefault && (provider.providerRole ?? "text") === "text");
    return { value: current ?? "", options, warning: verificationWarning(profile, unexpired) };
  }
  const saved = providers.find(provider => provider.id === current);
  return { value: current, options: [...options, { value: current, label: `${saved?.name ?? "Unknown provider"} (unavailable)`, disabled: true }],
    warning: TRACKING_PROVIDER_UNAVAILABLE_WARNING };
}
