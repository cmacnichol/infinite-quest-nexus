import type { CampaignTurnControlStyle } from "@infinite-quest/contracts";

export function renderPlayModeSelect(
  select: HTMLSelectElement,
  input: {
    current: CampaignTurnControlStyle | null;
    activeTurnNumber?: number;
    includeActionOnly: boolean;
    value?: CampaignTurnControlStyle | null;
  }
): boolean;
