import { describe, expect, it } from "vitest";
import type { CampaignRuntimeStateResponse } from "../../packages/contracts/src/index.js";
import {
  GAME_DATA_KEPT_NOTE,
  GAME_TRACKERS_TITLE,
  buildCurrentStateUpdate,
  campaignHidesGameData,
  createCampaignContinuityDraft
} from "../../packages/client-core/src/campaign-state-editor.js";

const storedState: CampaignRuntimeStateResponse = {
  campaignId: "11111111-1111-4111-8111-111111111111",
  activeTurnNumber: 4,
  viewedTurnNumber: 4,
  isCurrent: true,
  revision: 8,
  updatedAt: "2026-12-04T00:00:00.000Z",
  continuitySummary: "The harbor is quiet.",
  openThreads: ["Find the keeper."],
  canonicalFacts: [{ id: "22222222-2222-4222-8222-222222222222", content: "The lens is moon glass." }],
  scratchpad: "Private continuity.",
  trackers: [{ id: "trust", name: "Trust", value: "wary", rules: "Changes through dialogue." }],
  rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "Steady." }],
  eventTriggers: [{
    id: "lens-lit", label: "Lens lit", timing: "after", condition: "The lens is lit.",
    effect: "Reveal the sea road.", addTextAfter: true, triggeredCount: 0,
    lastTriggeredTurn: null, lastTriggeredAt: null
  }],
  pendingEventTriggers: [],
  recordedResolution: null
};

describe("campaign state editor Play Mode gating", () => {
  it("the Storyteller state editor hides stats, triggers and Game trackers", () => {
    expect(campaignHidesGameData("flexible_scene")).toBe(true);
    expect(GAME_DATA_KEPT_NOTE).toBe("Stats and Game trackers are kept but not used in Storyteller campaigns.");
  });

  it("a Game campaign still shows Game trackers", () => {
    expect(campaignHidesGameData("action_only")).toBe(false);
    expect(campaignHidesGameData("flexible_action")).toBe(false);
    expect(campaignHidesGameData(undefined)).toBe(false);
    expect(GAME_TRACKERS_TITLE).toBe("Game trackers");
  });

  it("its save payload repeats the stored values unchanged", () => {
    const draft = { ...createCampaignContinuityDraft(storedState), scratchpad: "Edited scratchpad." };
    // A hidden editor may hold an empty or stale tracker list; Storyteller must ignore it.
    const request = buildCurrentStateUpdate(storedState, draft, { trackers: [], turnControlStyle: "flexible_scene" });

    expect(request.scratchpad).toBe("Edited scratchpad.");
    expect(request.trackers).toEqual(storedState.trackers);
    expect(request.rpgStats).toEqual(storedState.rpgStats);
    expect(request.eventTriggers).toEqual(storedState.eventTriggers);
    expect(request.pendingEventTriggers).toEqual(storedState.pendingEventTriggers);
  });

  it("a Game save still sends the edited Game trackers", () => {
    const draft = createCampaignContinuityDraft(storedState);
    const edited = [{ id: "trust", name: "Trust", value: "warm", rules: "" }];
    const request = buildCurrentStateUpdate(storedState, draft, { trackers: edited, turnControlStyle: "flexible_action" });

    expect(request.trackers).toEqual(edited);
    expect(request.rpgStats).toEqual(storedState.rpgStats);
  });
});
