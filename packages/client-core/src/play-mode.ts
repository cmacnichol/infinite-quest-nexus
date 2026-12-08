import {
  changesPlayMode,
  playModeLocked,
  type CampaignTurnControlStyle
} from "@infinite-quest/contracts";

export type PlayModeOption = { value: CampaignTurnControlStyle; label: string; disabled: boolean };

export const PLAY_MODE_FIELD_LABEL = "Play Mode";
export const PLAY_MODE_DEFAULT_FIELD_LABEL = "Default Play Mode for new campaigns";
export const PLAY_MODE_NOTE = "Game uses Action turns, stats and Game trackers. Storyteller continues the story from your directions; stats and Game trackers are kept but not used.";
export const PLAY_MODE_LOCKED_NOTE = "Play Mode can't change after the first turn. Action only and Flexible can still be switched.";

export function playModeOptions(input: {
  current: CampaignTurnControlStyle | null;
  activeTurnNumber: number;
  includeActionOnly: boolean;
}): PlayModeOption[] {
  const locked = input.current !== null && playModeLocked(input.activeTurnNumber);
  const options: Array<Omit<PlayModeOption, "disabled">> = input.includeActionOnly
    ? [
      { value: "action_only", label: "Game — Action only" },
      { value: "flexible_action", label: "Game — Flexible" },
      { value: "flexible_scene", label: "Storyteller" }
    ]
    : [
      { value: "flexible_action", label: "Game" },
      { value: "flexible_scene", label: "Storyteller" }
    ];
  return options.map((option) => ({
    ...option,
    disabled: locked && input.current !== null && changesPlayMode(input.current, option.value)
  }));
}
