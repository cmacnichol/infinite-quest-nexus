import type { CampaignStoreController, CampaignProjection } from "@infinite-quest/client-core";
import type { CampaignApi, ReaderHistoryApi } from "@infinite-quest/client-web";
import type { TurnListResponse } from "@infinite-quest/contracts";
import type { StoryUiModel } from "./story-player-model";

const HISTORY_PAGE_LIMIT = 200;

type Turn = CampaignProjection["turns"][number];

export interface StoryHistoryController {
  sync(projection: Readonly<CampaignProjection>): void;
  /** A turn that is here already: a recent one, or an older one that was opened before. */
  turn(turnNumber: number): Turn | null;
  /** Every turn that is here, in order. */
  turns(): readonly Turn[];
  /** Shows any accepted turn. False when it does not exist, could not be read or another one was asked for since. */
  open(turnNumber: number): Promise<boolean>;
  /** Keeps an older turn that was read elsewhere, so it can be shown on its own. */
  keep(turn: Turn): void;
  /** Another turn is shown now, so the one that is still being fetched must not come up. */
  cancelOpening(): void;
  /** Loads all turns, for an export of the whole story. */
  complete(): Promise<StoryHistoryResult>;
  dispose(): void;
}

export type StoryHistoryResult = Readonly<{ campaignId: string; turns: readonly Turn[]; nextCursor: string | null }>;

export interface StoryHistoryControllerOptions {
  readonly campaigns: Pick<CampaignApi, "turns">;
  readonly readerHistory: Pick<ReaderHistoryApi, "getTurn">;
  readonly campaignStore: Pick<CampaignStoreController, "store" | "prependOlderTurns">;
  readonly model: Pick<StoryUiModel, "setViewTurnNumber" | "setOpeningTurnNumber">;
}

type HistoryEpoch = Readonly<{
  campaignId: string | null;
  syncToken: string | null;
  activeTurnNumber: number;
  latestTurnId: string | null;
  oldestTurnId: string | null;
  nextTurnsCursor: string | null;
}>;

function sortedTurns<T extends { turnNumber: number }>(turns: readonly T[]): readonly T[] {
  return [...turns].sort((left, right) => left.turnNumber - right.turnNumber);
}

function currentEpoch(projection: Readonly<CampaignProjection>): HistoryEpoch {
  const turns = sortedTurns(projection.turns);
  return {
    campaignId: projection.campaign?.id ?? null,
    syncToken: projection.syncToken,
    activeTurnNumber: projection.campaign?.activeTurnNumber ?? 0,
    latestTurnId: turns.at(-1)?.id ?? null,
    oldestTurnId: turns[0]?.id ?? null,
    nextTurnsCursor: projection.nextTurnsCursor
  };
}

const sameEpoch = (left: HistoryEpoch, right: HistoryEpoch): boolean => JSON.stringify(left) === JSON.stringify(right);

function mergeTurns<T extends { id: string; turnNumber: number }>(existing: readonly T[], incoming: readonly T[]): readonly T[] {
  const byNumber = new Map<number, T>();
  const byId = new Map<string, T>();
  for (const candidate of [...existing, ...incoming]) {
    const existingByNumber = byNumber.get(candidate.turnNumber);
    const existingById = byId.get(candidate.id);
    if (existingByNumber && existingByNumber.id !== candidate.id) {
      throw new Error(`Story history turn number ${candidate.turnNumber} has conflicting identities.`);
    }
    if (existingById && existingById.turnNumber !== candidate.turnNumber) {
      throw new Error(`Story history turn ${candidate.id} has conflicting numbers.`);
    }
    if (!existingByNumber && !existingById) {
      byNumber.set(candidate.turnNumber, candidate);
      byId.set(candidate.id, candidate);
    }
  }
  return sortedTurns([...byNumber.values()]);
}

export function createStoryHistoryController(options: StoryHistoryControllerOptions): StoryHistoryController {
  const project = () => options.campaignStore.store.get();
  let projection = project();
  let completing: Readonly<{ epoch: HistoryEpoch; promise: Promise<StoryHistoryResult> }> | null = null;
  /** Older turns that were opened one by one. */
  const opened = new Map<number, Turn>();
  let request = 0;
  let abort: AbortController | null = null;
  let disposed = false;

  const turn = (turnNumber: number): Turn | null =>
    projection.turns.find((candidate) => candidate.turnNumber === turnNumber) ?? opened.get(turnNumber) ?? null;
  const latest = (): number => projection.campaign?.activeTurnNumber ?? 0;

  const open = async (turnNumber: number): Promise<boolean> => {
    const campaignId = projection.campaign?.id;
    if (disposed || campaignId === undefined || !Number.isSafeInteger(turnNumber) || turnNumber < 1 || turnNumber > latest()) return false;
    const current = ++request;
    abort?.abort();
    abort = null;
    const show = (): true => {
      options.model.setOpeningTurnNumber(null);
      options.model.setViewTurnNumber(turnNumber);
      return true;
    };
    if (turn(turnNumber)) return show();
    const controller = abort = new AbortController();
    options.model.setOpeningTurnNumber(turnNumber);
    try {
      const response = await options.readerHistory.getTurn(campaignId, turnNumber, controller.signal);
      if (disposed || current !== request) return false;
      if (response.campaignId !== campaignId || response.turn.turnNumber !== turnNumber || projection.campaign?.id !== campaignId || turnNumber > latest()) {
        options.model.setOpeningTurnNumber(null);
        return false;
      }
      opened.set(turnNumber, response.turn);
      return show();
    } catch {
      if (!disposed && current === request) options.model.setOpeningTurnNumber(null);
      return false;
    }
  };

  const cancelOpening = (): void => {
    if (!abort) return;
    request += 1;
    abort.abort();
    abort = null;
    options.model.setOpeningTurnNumber(null);
  };

  const complete = (): Promise<StoryHistoryResult> => {
    const initial = project();
    const epoch = currentEpoch(initial);
    const campaignId = epoch.campaignId;
    if (disposed || campaignId === null) return Promise.resolve({ campaignId: "", turns: [], nextCursor: null });
    if (completing && sameEpoch(completing.epoch, epoch)) return completing.promise;
    const isCurrent = () => !disposed && sameEpoch(currentEpoch(project()), epoch);
    const unfinished = (): StoryHistoryResult => {
      const current = project();
      return { campaignId: current.campaign?.id ?? campaignId, turns: sortedTurns(current.turns), nextCursor: current.nextTurnsCursor };
    };
    const promise = (async (): Promise<StoryHistoryResult> => {
      let cursor = initial.nextTurnsCursor;
      let turns = sortedTurns(initial.turns);
      const older: TurnListResponse["turns"][number][] = [];
      const seen = new Set<string>();
      // The place to go on from is not known any more once a turn was accepted here. Then the pages begin at the latest turn.
      let missing = cursor !== null || (turns[0]?.turnNumber ?? 1) > 1;
      while (missing) {
        if (cursor !== null) {
          if (seen.has(cursor)) throw new Error(`Story history cursor did not advance: ${cursor}`);
          seen.add(cursor);
        }
        const page: TurnListResponse = await options.campaigns.turns(campaignId, { ...(cursor === null ? {} : { before: cursor }), limit: HISTORY_PAGE_LIMIT }, undefined);
        if (!isCurrent() || page.campaignId !== campaignId) return unfinished();
        turns = mergeTurns<Turn>(turns, page.turns);
        older.push(...page.turns.filter(({ id }) => !initial.turns.some((candidate) => candidate.id === id)));
        cursor = page.nextCursor;
        missing = cursor !== null;
      }
      if (older.length) options.campaignStore.prependOlderTurns({ campaignId, turns: older, nextCursor: null });
      return { campaignId, turns, nextCursor: null };
    })().finally(() => { if (completing?.promise === promise) completing = null; });
    completing = { epoch, promise };
    return promise;
  };

  return {
    sync(next) {
      const before = projection;
      projection = next;
      const active = before.campaign?.activeTurnNumber ?? 0;
      const remains = (turnNumber: number): boolean | null => {
        const id = before.turns.find((candidate) => candidate.turnNumber === turnNumber)?.id;
        return id === undefined ? null : next.turns.some((candidate) => candidate.id === id);
      };
      if (before.campaign?.id !== next.campaign?.id) opened.clear();
      else if (remains(active) === false) {
        // The latest turn was written again or undone. When the one before it is gone too, any older turn could be another one now.
        if (remains(active - 1)) opened.delete(active); else opened.clear();
      }
    },
    turn,
    turns: () => sortedTurns([...projection.turns, ...[...opened.values()].filter((item) => !projection.turns.some((candidate) => candidate.turnNumber === item.turnNumber))]),
    open,
    keep: (read) => { if (!projection.turns.some((candidate) => candidate.turnNumber === read.turnNumber)) opened.set(read.turnNumber, read); },
    cancelOpening,
    complete,
    dispose() {
      disposed = true;
      abort?.abort();
      completing = null;
    }
  };
}
