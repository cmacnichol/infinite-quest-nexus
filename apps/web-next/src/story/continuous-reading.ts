import {
  STORY_CONTINUOUS_READER_WINDOW_LIMIT, beginStoryContinuousReaderGroup, beginStoryContinuousReaderRetry, createStoryContinuousReaderState, reconcileStoryAcceptedSceneReplacement,
  settleStoryContinuousReaderAnchorRefresh, settleStoryContinuousReaderAnchorRefreshFailure, settleStoryContinuousReaderFailure, settleStoryContinuousReaderResponse,
  type CampaignProjection, type StoryContinuousReaderFailureKind, type StoryContinuousReaderRequest, type StoryContinuousReaderState
} from "@infinite-quest/client-core";
import type { ReaderHistoryApi } from "@infinite-quest/client-web";
import type { SceneGroupState } from "./reader/reader.js";

type Turn = CampaignProjection["turns"][number];

const FAILURES: Readonly<Record<StoryContinuousReaderFailureKind, string>> = {
  request: "Couldn't load this scene group. Try again.",
  "history-changed": "Story history changed. Retry this scene group.",
  "anchor-changed": "This scene was replaced. Refresh the scene group to continue.",
  protocol: "Couldn't use this scene group. Try again."
};

export interface ContinuousReading {
  /** The scenes on the page, or none while continuous reading is off. */
  turns(): readonly Turn[];
  group(): SceneGroupState | null;
  /** Begins with the scenes around `turn`. */
  start(projection: Readonly<CampaignProjection>, turn: Turn): void;
  /** Takes over accepted, corrected and undone turns. The scene that is being read stays on the page, unless it is gone. */
  sync(projection: Readonly<CampaignProjection>, readTurnNumber: number | null): void;
  load(direction: "older" | "newer"): Promise<void>;
  retry(): Promise<void>;
  stop(): void;
}

function failureKind(error: unknown): StoryContinuousReaderFailureKind {
  const { statusCode, status, domainCode, code, name } = (error ?? {}) as Readonly<Record<string, unknown>>;
  if (Number(statusCode ?? status) === 409) {
    if ((domainCode ?? code) === "reader_history_changed") return "history-changed";
    if ((domainCode ?? code) === "reader_anchor_changed") return "anchor-changed";
  }
  return name === "ApiContractError" || name === "ZodError" ? "protocol" : "request";
}

/** Shows up to ten scenes at a time, so a long story stays quick to draw. */
export function createContinuousReading(api: Pick<ReaderHistoryApi, "getSceneWindow" | "getTurn">, onChange: () => void): ContinuousReading {
  let state: StoryContinuousReaderState | null = null;
  let direction: "older" | "newer" = "older";
  let latestTurnNumber = 0, latestTurnId: string | undefined;
  let epoch = 0;
  let abort: AbortController | null = null;

  const begin = (projection: Readonly<CampaignProjection>, turn: Turn | null) => {
    abort?.abort();
    const campaignId = projection.campaign?.id;
    if (!campaignId || !turn) { state = null; return; }
    latestTurnNumber = projection.campaign!.activeTurnNumber;
    latestTurnId = projection.turns.find((item) => item.turnNumber === latestTurnNumber)?.id;
    const created = createStoryContinuousReaderState({
      scope: { campaignId, loadEpoch: ++epoch },
      residentTurns: projection.turns as never,
      selectedTurn: { campaignId, turn: turn as never }
    });
    state = created.status === "ready" ? created.state : null;
  };

  const request = async (sent: StoryContinuousReaderRequest): Promise<void> => {
    const controller = abort = new AbortController();
    try {
      const response = await api.getSceneWindow(sent.campaignId, sent.apiRequest, controller.signal);
      if (state) state = settleStoryContinuousReaderResponse(state, sent, response);
    } catch (error) {
      if (state) state = settleStoryContinuousReaderFailure(state, sent, failureKind(error));
    }
    if (!controller.signal.aborted) onChange();
  };

  return {
    turns: () => state?.turns ?? [],
    group() {
      const first = state?.turns[0], last = state?.turns.at(-1);
      if (!state || !first || !last) return null;
      return {
        older: first.turnNumber > 1 && state.edgeAvailability.older !== false,
        newer: last.turnNumber < latestTurnNumber && state.edgeAvailability.newer !== false,
        loading: state.status === "loading" ? direction : null,
        failed: state.status === "error" ? { direction, text: FAILURES[state.failureKind ?? "request"] } : null
      };
    },
    start: begin,
    sync(projection, readTurnNumber) {
      if (!state) return;
      const active = projection.campaign?.activeTurnNumber ?? 0;
      const resident = (turnNumber: number) => projection.turns.find((turn) => turn.turnNumber === turnNumber) ?? null;
      const last = state.turns.at(-1);
      const undone = projection.campaign?.id !== state.scope.campaignId || active < latestTurnNumber
        || (latestTurnId !== undefined && active > latestTurnNumber && !projection.turns.some((turn) => turn.id === latestTurnId));
      // New turns follow the last scene only when that one was the latest, and when the scene that is being read still fits on the page with them.
      const fits = readTurnNumber === null || readTurnNumber > active - STORY_CONTINUOUS_READER_WINDOW_LIMIT;
      if (undone || (active > latestTurnNumber && last?.turnNumber === latestTurnNumber && fits)) { begin(projection, resident(active)); return; }
      // The new turns can be loaded below. The server does not accept what it said about the story before them.
      if (active > latestTurnNumber) state = { ...state, historyTokenStale: true, edgeAvailability: { ...state.edgeAvailability, newer: null } };
      latestTurnNumber = active;
      latestTurnId = resident(active)?.id;
      for (const shown of state.turns) {
        const current = resident(shown.turnNumber);
        if (current && JSON.stringify(current) !== JSON.stringify(shown)) {
          abort?.abort();
          state = reconcileStoryAcceptedSceneReplacement(state, current as never);
        }
      }
    },
    async load(next) {
      if (!state) return;
      const started = beginStoryContinuousReaderGroup(state, next);
      if (!started.request) return;
      direction = next;
      state = started.state;
      onChange();
      await request(started.request);
    },
    async retry() {
      if (!state) return;
      const started = beginStoryContinuousReaderRetry(state);
      if (!started.request && !started.anchorRefreshRequest) return;
      state = started.state;
      onChange();
      if (started.request) return request(started.request);
      const refresh = started.anchorRefreshRequest!;
      const controller = abort = new AbortController();
      let next: StoryContinuousReaderRequest | null = null;
      try {
        const response = await api.getTurn(refresh.campaignId, refresh.turnNumber, controller.signal);
        if (state) ({ state, request: next } = settleStoryContinuousReaderAnchorRefresh(state, refresh, response));
      } catch {
        if (state) state = settleStoryContinuousReaderAnchorRefreshFailure(state, refresh);
      }
      if (next) return request(next);
      if (!controller.signal.aborted) onChange();
    },
    stop() { abort?.abort(); state = null; }
  };
}
