import { CAST_TRACKING_PROBLEM_COPY, TRACKING_PROVIDER_TYPES, type CampaignTrackingDefault, type CastTrackingProblem } from "@infinite-quest/contracts";
export { TRACKING_PROVIDER_TYPES };

export const TRACKING_PROVIDER_FIELD_LABEL = "Tracking provider";
export const TRACKING_PROVIDER_STORY_LABEL = "Story provider";
export const TRACKING_PROVIDER_HELP = "Tracks characters in new turns and in scans of earlier turns. Default is the campaign's Auxiliary model when it can track characters, and else the story model. Story provider is always the story model.";
export const TRACKING_PROVIDER_UNAVAILABLE_WARNING = "This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it.";

export type TrackingProviderChoice = { id: string; name: string; providerRole?: string; providerType: string; enabled?: boolean;
  defaultModel?: string; isDefault?: boolean;
  responseFormatCapability?: { model: string; operations: readonly {
    operation: string; streaming: boolean; status: string; reason?: string | null; expiresAt?: unknown
  }[] };
};
export type TrackingProviderView = {
  /** `default`, `story` or a profile ID. */
  value: string;
  options: { value: string; label: string; disabled: boolean }[];
  /** Set when the saved provider cannot track characters now. */
  warning: string | null;
  /** Which model the default is now, and why it is not the Auxiliary model. Empty until that is known. */
  defaultNote: string;
  /** The label of the button that checks the Auxiliary model. Null when a check would not help. */
  check: string | null;
};
export type TrackingProviderContext = {
  storyProfileId?: string | null | undefined;
  /** The campaign's own choice of an Auxiliary model. */
  auxiliaryModelChoice?: string | undefined;
  /** What the server says about the default. Absent: not read yet. Null: it could not be read. */
  trackingDefault?: CampaignTrackingDefault | null | undefined;
  unexpired?: ((expiresAt: string) => boolean) | undefined;
};
/** Problems that lie in the settings of the profile. A test request would not change them. */
const SETTLED_PROBLEMS: readonly CastTrackingProblem[] = ["provider_missing", "provider_unsupported", "manual_check_required", "model_unnamed", "context_too_small"];

function defaultNote({ trackingDefault: known, auxiliaryModelChoice }: TrackingProviderContext): string {
  if (known === undefined) return "";
  if (known === null) return "Nexus could not read which model the default is now.";
  const { auxiliary, problem } = known;
  if (auxiliary && !problem) return `Default now uses ${auxiliary.model}. When it cannot read a turn, the story model reads that turn.`;
  if (auxiliary) return problem === "check_running" ? `Default now uses the story model, until Nexus has checked ${auxiliary.name}.`
    : `Default now uses the story model instead of ${auxiliary.name}. ${CAST_TRACKING_PROBLEM_COPY[problem!]}`;
  return `Default now uses the story model, because ${auxiliaryModelChoice === "story" ? "this campaign uses it in place of an Auxiliary model"
    : auxiliaryModelChoice && auxiliaryModelChoice !== "default" ? "the Auxiliary model of this campaign is unavailable" : "there is no default Auxiliary model"}.`;
}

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
 * The Tracking provider select: the default, the story provider, then the profiles that can track characters, by name.
 * A saved provider that cannot be used stays in the list, selected and disabled, because the server does not
 * replace it with another one.
 */
export function trackingProviderView(providers: readonly TrackingProviderChoice[], current: string, context: TrackingProviderContext = {}): TrackingProviderView {
  const { trackingDefault: known, storyProfileId, unexpired = () => true } = context, { auxiliary = null, problem = null } = known ?? {};
  const note = { defaultNote: defaultNote(context), check: auxiliary && problem && !SETTLED_PROBLEMS.includes(problem) ? problem === "check_running" ? "Check now" : "Check again" : null };
  const options = [{ value: "default", label: known ? `Default: ${auxiliary && !problem ? auxiliary.name : "story model"}` : "Default", disabled: false },
    { value: "story", label: TRACKING_PROVIDER_STORY_LABEL, disabled: false },
    ...providers.filter(canTrack).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map(provider => ({ value: provider.id, label: provider.name, disabled: false }))];
  if (options.some(option => option.value === current)) {
    const selected = current === "default" || current === "story" ? storyProfileId : current;
    const profile = selected ? providers.find(provider => provider.id === selected)
      : providers.find(provider => provider.isDefault && (provider.providerRole ?? "text") === "text");
    // The story model is of no concern while the Auxiliary model tracks, or until it is known which of them does.
    const other = current === "default" && (known === undefined || auxiliary !== null && !problem);
    return { value: current, options, warning: other ? null : verificationWarning(profile, unexpired), ...note };
  }
  const saved = providers.find(provider => provider.id === current);
  return { value: current, options: [...options, { value: current, label: `${saved?.name ?? "Unknown provider"} (unavailable)`, disabled: true }],
    warning: TRACKING_PROVIDER_UNAVAILABLE_WARNING, ...note };
}
