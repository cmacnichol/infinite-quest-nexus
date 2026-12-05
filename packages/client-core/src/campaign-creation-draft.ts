import {
  campaignCreateSchema,
  normalizeHistoricalDefaultTurnControlStyle,
  playableCharacterSchema,
  type CampaignCreateRequest,
  type CampaignTurnControlStyle,
  type CharacterTrackingSetting,
  type HistoricalCampaignTurnControlStyle
} from "@infinite-quest/contracts";

export type CampaignCreationDraft = {
  worldId: string;
  worldVersionId: string;
  title: string;
  selectedCharacterId: string | null;
  turnControlStyle: CampaignTurnControlStyle;
  characterTracking: CharacterTrackingSetting;
  startAfterCreate: boolean;
  startingCast?: { characterId: string; alwaysInContext: boolean }[];
};

/** Server-provided summary of the selected immutable version and its playable characters. */
export type CampaignCreationWorld = {
  id: string;
  worldVersionId: string;
  title: string;
  playableCharacters: readonly { id: string; name: string }[];
};

export type CampaignCreationUserSettings = {
  defaultTurnControlStyle?: HistoricalCampaignTurnControlStyle;
};

export function createCampaignCreationDraft(input: {
  world: CampaignCreationWorld;
  userSettings?: CampaignCreationUserSettings;
}): CampaignCreationDraft {
  const worldId = campaignCreateSchema.shape.worldVersionId.parse(input.world.id);
  const worldVersionId = campaignCreateSchema.shape.worldVersionId.parse(input.world.worldVersionId);
  const playableCharacters = playableCharacterSchema.array().parse(input.world.playableCharacters);
  const selectedCharacterId = playableCharacters[0]?.id ?? null;

  if (!selectedCharacterId) {
    throw new Error("This world version has no available playable character for a campaign.");
  }

  return {
    worldId,
    worldVersionId,
    title: "",
    selectedCharacterId,
    turnControlStyle: normalizeHistoricalDefaultTurnControlStyle(input.userSettings?.defaultTurnControlStyle),
    characterTracking: "track_and_use",
    startAfterCreate: true
  };
}

export function buildCampaignCreateRequest(draft: CampaignCreationDraft): CampaignCreateRequest {
  if (!draft.selectedCharacterId) {
    throw new Error("Select an available playable character before creating the campaign.");
  }

  return campaignCreateSchema.parse({
    worldVersionId: draft.worldVersionId,
    title: draft.title,
    selectedCharacterId: draft.selectedCharacterId,
    turnControlStyle: draft.turnControlStyle,
    characterTracking: draft.characterTracking,
    ...(draft.startingCast?.length ? { startingCast: draft.startingCast } : {})
  });
}

export const STARTING_CAST_DEFAULT_LIMIT = 30;

/**
 * Whether a world character is ticked by default in a new campaign's starting cast.
 * Can start as only (playable) characters and the chosen starting character are never ticked.
 * Starts in the story characters are ticked until the limit is reached. `overLimit` reports a character
 * that would have been ticked but for the limit.
 */
export function defaultStartingCastTick(
  item: { id: string; campaignUse?: string; startingCastDefault?: boolean },
  context: { mainCharacterId: string; selectedCount: number }
): { selected: boolean; overLimit: boolean } {
  const eligible = item.campaignUse !== "playable" && item.id !== context.mainCharacterId && item.startingCastDefault === true;
  const selected = eligible && context.selectedCount < STARTING_CAST_DEFAULT_LIMIT;
  return {
    selected,
    overLimit: !selected && item.startingCastDefault === true && item.campaignUse !== "playable" && context.selectedCount >= STARTING_CAST_DEFAULT_LIMIT
  };
}
