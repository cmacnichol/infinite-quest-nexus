import { parseHTML } from "linkedom";
import { createCampaignStore } from "../../packages/client-core/src/index.js";
import { campaignSyncStatusSchema, type CampaignSummary, type CampaignSyncStatus, type TurnSummary, type UserProfile } from "../../packages/contracts/src/index.js";
import { vi } from "vitest";
import type { StoryPlayerComposition } from "../../apps/web-next/src/story-player-composition.js";
import { storyTurn } from "../helpers/story-turns.js";
import { installDialogs } from "../helpers/dialogs.js";
import { readerStores, type FakeReaderStores } from "../helpers/reader-stores.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const worldVersionId = "22222222-2222-4222-8222-222222222222";

export function createStoryTestDom(): { document: Document; window: Window & typeof globalThis; root: HTMLElement } {
  const { document, window } = parseHTML("<body><div id=app></div></body>");
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Story test fixture root is missing.");
  installDialogs(document as unknown as Document);
  return { document, window: window as unknown as Window & typeof globalThis, root };
}

type TurnControlStyle = CampaignSummary["turnControlStyle"];

function campaignSummary(turnControlStyle: TurnControlStyle, activeTurnNumber: number): CampaignSummary {
  return {
    id: campaignId,
    title: "Campaign under test",
    status: "active",
    activeTurnNumber,
    createdAt: "2026-08-18T00:00:00.000Z",
    updatedAt: "2026-08-18T00:00:00.000Z",
    storyLengthProfile: "standard",
    storyContextBudgetTokens: 32_000,
    turnControlStyle,
    characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
    selectedCharacterId: null,
    selectedCharacterName: null,
    worldId: "33333333-3333-4333-8333-333333333333",
    worldTitle: "World under test",
    worldVersionId,
    textProviderProfileId: "44444444-4444-4444-8444-444444444444",
    imageProviderProfileId: null,
    worldVersionNumber: 1,
    latestWorldVersionNumber: 1,
    worldUpdateAvailable: false,
    costInformation: []
  };
}

/** The turn of a story that a test says nothing else about. */
const oneTurn = (pointOfViewCharacterId?: string): TurnSummary => storyTurn(1, {
  action: "Proceed.", narration: "The story continues.", choices: ["Open the door", "Open the door"],
  ...(pointOfViewCharacterId ? { pointOfViewCharacterId } : {})
});

/** What the server says about a story whose last turns are `turns`. */
export function storyTestSync(turns: readonly TurnSummary[] = [oneTurn()], turnControlStyle: TurnControlStyle = "action_only"): CampaignSyncStatus {
  const activeTurnNumber = turns.at(-1)?.turnNumber ?? 0;
  const campaign = {
    id: campaignId,
    title: "Campaign under test",
    activeTurnNumber,
    worldVersionId,
    storyLengthProfile: "standard",
    storyContextBudgetTokens: 32_000,
    turnControlStyle,
    characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
    updatedAt: "2026-08-18T00:00:00.000Z",
    selectedCharacterId: null,
    selectedCharacterName: "",
    characterSnapshot: null,
    characterProfile: null,
    characterProfileRevision: 0,
    status: "active"
  };
  return campaignSyncStatusSchema.parse({
    ...campaign,
    campaign,
    world: {
      id: "33333333-3333-4333-8333-333333333333",
      title: "World under test",
      versionNumber: 1,
      genre: "",
      tone: "",
      premise: "A real world premise.",
      backgroundStory: "A real world background.",
      character: "",
      firstAction: "Take the real first action.",
      rules: "",
      playableCharacters: []
    },
    playerConfig: {
      selectedCharacterId: null,
      selectedCharacterName: "",
      characterSnapshot: null,
      characterProfile: null,
      characterProfileRevision: 0,
      rpgStats: [], trackers: [], eventTriggers: [], useRpgStats: false, suppressEventTriggers: false
    },
    pendingGeneration: null,
    generationRecovery: null,
    syncToken: `sync-${activeTurnNumber}`,
    turnWindowMode: "replace",
    turns: { campaignId, nextCursor: (turns[0]?.turnNumber ?? 1) > 1 ? "older" : null, turns }
  });
}

export function createStoryTestComposition(options: {
  turnControlStyle?: TurnControlStyle;
  autoSubmitTurnChoices?: boolean;
  classifyTurnInput?: ReturnType<typeof vi.fn>;
  /** Who led the accepted turn. */
  pointOfViewCharacterId?: string;
  /** The turns that come with the page. */
  turns?: readonly TurnSummary[];
  settings?: Partial<UserProfile["settings"]>;
  /** What this device kept from an earlier visit. */
  stores?: FakeReaderStores;
} = {}): StoryPlayerComposition {
  const status = storyTestSync(options.turns ?? [oneTurn(options.pointOfViewCharacterId)], options.turnControlStyle);
  return {
    api: {
      campaigns: {
        list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary(options.turnControlStyle ?? "action_only", status.campaign.activeTurnNumber)] }),
        classifyTurnInput: options.classifyTurnInput ?? vi.fn(),
        turns: vi.fn(), state: vi.fn()
      },
      generation: { syncStatus: vi.fn().mockResolvedValue(status) },
      session: { get: vi.fn().mockResolvedValue({ user: {
        id: "77777777-7777-4777-8777-777777777777", settings: { autoSubmitTurnChoices: options.autoSubmitTurnChoices === true, ...options.settings }
      } }) }
    },
    campaignStore: createCampaignStore(),
    workflow: {
      submit: vi.fn(async () => ({
        campaignId,
        jobId: "55555555-5555-4555-8555-555555555555",
        operationKind: "append" as const,
        replacementTurnId: null,
        async *watch() { yield { type: "settled" as const, outcome: "discarded" as const, error: new Error("test discard") }; },
        async *retryGeneration() {},
        cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
      })),
      resume: vi.fn(async () => null)
    },
    readerHistory: {
      getTurn: vi.fn(async (_campaign: string, turnNumber: number) => ({ campaignId, turn: storyTurn(turnNumber) })),
      searchHistory: vi.fn(async () => ({ campaignId, items: [], nextCursor: null })), getSceneWindow: vi.fn()
    },
    ...(options.stores ?? readerStores()),
    illustrations: {}, idFactory: { create: () => "story-idempotency-key" }, clock: { now: () => 0 }, delay: {}
  } as unknown as StoryPlayerComposition;
}

export async function settleStoryTest(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}
