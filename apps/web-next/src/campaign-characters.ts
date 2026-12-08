import { playModeForTurnControl, type CurrentPointOfView } from "@infinite-quest/client-core";
import { createCampaignCastApi, type CampaignCastApi, type NexusApiClient } from "@infinite-quest/client-web";
import type { CampaignTurnControlStyle } from "@infinite-quest/contracts";
import { characterPageProfile, createLegacyCastPanel } from "../../web/src/campaign-cast-panel.js";

export type CampaignCharactersOptions = {
  /** The story player's API client (`composition.api`). */
  api: Pick<NexusApiClient, "campaigns" | "generation">;
  cast?: CampaignCastApi;
  campaignId(): string | null;
  turnControlStyle(): unknown;
  generationActive(): boolean;
  navigateToTurn(turn: number): Promise<void>;
  /** The Story page's selector: who the next turn follows. */
  pointOfView?(): Promise<CurrentPointOfView | null>;
  /** The list or a character page is shown, by any route. */
  onShown?(): void;
  onClosed?(): void;
};

/** As story's `campaignTurnControlStyle()`: an unknown or missing style is Flexible action. */
function turnControlStyle(value: unknown): CampaignTurnControlStyle {
  return value === "flexible_scene" || value === "action_only" ? value : "flexible_action";
}

/**
 * Web-next's host for the shared Characters panel. Like story, it passes `checkLock` and no `campaignPage`,
 * so the panel polls the generation lock while a character page is open. The cast list's capability decides cast editing.
 */
export function createCampaignCharacters(options: CampaignCharactersOptions) {
  const { api } = options;
  const panel = createLegacyCastPanel({
    api: options.cast ?? createCampaignCastApi(),
    campaignId: options.campaignId,
    generationActive: options.generationActive,
    checkLock: async campaign => {
      const status = await api.generation.syncStatus(campaign);
      return Boolean(status.pendingGeneration || status.generationRecovery?.status === "recoverable");
    },
    playMode: () => playModeForTurnControl(turnControlStyle(options.turnControlStyle())),
    loadProfile: async campaign => characterPageProfile(await api.campaigns.getCharacterProfile(campaign)),
    castEditing: () => true,
    saveProfile: (campaign, update) => api.campaigns.updateCharacterProfile(campaign, update),
    organizeCharacter: (campaign, request) => api.campaigns.organizeCharacter(campaign, request),
    navigateToTurn: options.navigateToTurn,
    pointOfView: async () => await options.pointOfView?.() ?? null,
    onShown: () => options.onShown?.(),
    onClosed: () => options.onClosed?.()
  });
  return {
    /** `"starting"` opens the Starting Character's page; a character id opens that character; nothing opens the cast list. */
    open(target?: "starting" | string | null, opener?: HTMLElement | null, show?: { fleshOut?: boolean }): Promise<void> {
      return typeof target === "string" ? panel.open(target, opener ?? null, show) : panel.open(opener ?? null);
    },
    dispose(): void { panel.dispose(); }
  };
}
