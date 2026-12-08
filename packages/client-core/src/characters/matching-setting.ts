import { CHARACTER_MATCHING_LIMIT_COPY, type CharacterMatchingSetting, type CharactersWorkspaceStatus } from "@infinite-quest/contracts";

export const CHARACTER_MATCHING_FIELD_LABEL = "Character matching";
/** Shown under the options. */
export const CHARACTER_MATCHING_HELP = "Applies to turns from now on. Items already waiting stay in Needs attention.";
export const CHARACTER_MATCHING_UPGRADE_NOTICE = "Characters are now matched automatically when the match is clear. This applies to new turns only.";
export const CHARACTER_MATCHING_OPTIONS: readonly { value: CharacterMatchingSetting; label: string; help: string }[] = Object.freeze([
  { value: "confident_v3", label: "Automatic when confident", help: "Clear matches are made for you and can be undone. Unclear names still wait for your answer." },
  { value: "strict", label: "Always ask", help: "Every new name waits for your answer." }
]);

export type MatchingSettingView = {
  value: CharacterMatchingSetting;
  options: { value: CharacterMatchingSetting; label: string; help: string; disabledReason: string | null }[];
  statusLine: string;
  /** True for a campaign from before automatic matching that now matches automatically and has not chosen. */
  upgradeNotice: boolean;
};

export function characterMatchingLabel(value: CharacterMatchingSetting): string {
  return CHARACTER_MATCHING_OPTIONS.find(option => option.value === value)!.label;
}

/**
 * The matching options and status line. A campaign that has not chosen shows what is in effect; a limited campaign
 * shows its stored choice, and the status line says how it works now. Without a status there is no status line.
 */
export function matchingSettingView(status: CharactersWorkspaceStatus["characterMatching"], current: CharacterMatchingSetting | null): MatchingSettingView {
  const limit = status?.limitedBy ? CHARACTER_MATCHING_LIMIT_COPY[status.limitedBy] : null;
  const value = current ?? status?.effective ?? "confident_v3";
  const options = CHARACTER_MATCHING_OPTIONS.map(option => ({ ...option, disabledReason: option.value === "confident_v3" ? limit : null }));
  if (!status) return { value, options, statusLine: "", upgradeNotice: false };
  const effective = characterMatchingLabel(status.effective);
  const level = status.setting === null || status.setting === status.effective ? effective : `${characterMatchingLabel(status.setting)} (working as ${effective})`;
  return { value, options, statusLine: `${CHARACTER_MATCHING_FIELD_LABEL}: ${level}.${limit ? ` ${limit}` : ""}`,
    upgradeNotice: current === null && status.setting === null && status.effective === "confident_v3" };
}
