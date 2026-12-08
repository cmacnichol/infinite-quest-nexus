import { CHARACTER_TRACKING_LIMIT_COPY, type CharacterTrackingSetting, type CharactersWorkspaceStatus } from "@infinite-quest/contracts";

export const CHARACTER_TRACKING_FIELD_LABEL = "Character tracking";
/** Shown in place of a level for a legacy campaign that has never chosen one (null). */
export const CHARACTER_TRACKING_DEFAULT_LABEL = "Installation default";
export const CHARACTER_TRACKING_HELP = "Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent.";
export const CHARACTER_TRACKING_OPTIONS: readonly { value: CharacterTrackingSetting; label: string }[] = Object.freeze([
  { value: "off", label: "Off" },
  { value: "track", label: "Track characters" },
  { value: "track_and_use", label: "Track and use in story" }
]);

export type CharacterTrackingStatus = NonNullable<CharactersWorkspaceStatus["characterTracking"]>;
export type TrackingSettingView = {
  value: CharacterTrackingSetting | null;
  options: { value: CharacterTrackingSetting; label: string; disabledReason: string | null }[];
  help: string;
  statusLine: string;
};

export function characterTrackingLabel(value: CharacterTrackingSetting | null): string {
  return CHARACTER_TRACKING_OPTIONS.find(option => option.value === value)?.label ?? CHARACTER_TRACKING_DEFAULT_LABEL;
}

/**
 * The Character tracking select and status line. Only `editing_disabled` disables the options;
 * the other installation limits leave the setting editable and are explained in the status line.
 * Without a status (an older server, or no campaign yet) every option is enabled and there is no status line.
 */
export function trackingSettingView(status: CharacterTrackingStatus | undefined, current: CharacterTrackingSetting | null): TrackingSettingView {
  const editingOff = status?.limitedBy === "editing_disabled" ? CHARACTER_TRACKING_LIMIT_COPY.editing_disabled : null;
  const options = CHARACTER_TRACKING_OPTIONS.map(option => ({ ...option, disabledReason: editingOff }));
  if (!status) return { value: current, options, help: CHARACTER_TRACKING_HELP, statusLine: "" };
  const effective = characterTrackingLabel(status.effective);
  const level = status.setting === null ? `${CHARACTER_TRACKING_DEFAULT_LABEL} (${effective})`
    : status.setting === status.effective ? effective : `${characterTrackingLabel(status.setting)} (working as ${effective})`;
  const reason = status.limitedBy ? ` ${CHARACTER_TRACKING_LIMIT_COPY[status.limitedBy]}` : "";
  return { value: current, options, help: CHARACTER_TRACKING_HELP, statusLine: `${CHARACTER_TRACKING_FIELD_LABEL}: ${level}.${reason}` };
}
