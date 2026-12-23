import {
  createChoiceDraftSelection,
  turnInputModeForControlStyle,
  type ChoiceDraftSelection,
  type StoryTurnInputMode
} from "@infinite-quest/client-core";
import type { StoryLengthProfile } from "@infinite-quest/contracts";

export type StoryUiPhase = "chooser" | "loading" | "loaded" | "error" | "not_found";

export interface StoryUiState {
  readonly phase: StoryUiPhase;
  readonly viewTurnNumber: number | null;
  readonly draft: string;
  readonly choiceSelection: readonly number[];
  readonly choiceBaseText: string;
  readonly draftOwnerKey: string | null;
  readonly draftOwnerTurnNumber: number | null;
  readonly requestedInputMode: StoryTurnInputMode;
  readonly storyLengthProfileOverride: StoryLengthProfile | null;
  readonly continuousReading: boolean;
  readonly generationFollowing: boolean;
  /** A turn that is being fetched, to be shown next. */
  readonly openingTurnNumber: number | null;
  readonly message: string | null;
}

export interface StoryUiModel {
  get(): Readonly<StoryUiState>;
  subscribe(listener: (state: Readonly<StoryUiState>) => void): () => void;
  setViewTurnNumber(turnNumber: number | null): void;
  setOpeningTurnNumber(turnNumber: number | null): void;
  setContinuousReading(enabled: boolean): void;
  setGenerationFollowing(enabled: boolean): void;
  syncComposer(campaignId: string, acceptedTurnNumber: number, turnControlStyle: unknown): void;
  setComposerDraft(draft: string): void;
  restoreComposerDraft(draft: string): void;
  setChoiceDraft(selection: ChoiceDraftSelection, draft: string): void;
  setRequestedInputMode(mode: StoryTurnInputMode): void;
  setStoryLengthProfileOverride(profile: StoryLengthProfile | null): void;
  clearComposerDraft(): void;
  clearSubmittedComposerDraft(submittedDraft: string): void;
  setPhase(phase: StoryUiPhase): void;
  setMessage(message: string | null): void;
  dispose(): void;
}

const DEFAULT_STATE: StoryUiState = {
  phase: "loading",
  viewTurnNumber: null,
  draft: "",
  choiceSelection: [],
  choiceBaseText: "",
  draftOwnerKey: null,
  draftOwnerTurnNumber: null,
  requestedInputMode: "action",
  storyLengthProfileOverride: null,
  continuousReading: false,
  generationFollowing: true,
  openingTurnNumber: null,
  message: null
};

function isStoryLengthProfile(value: unknown): value is StoryLengthProfile {
  return value === "brief" || value === "standard" || value === "long" || value === "extended";
}

function localInitialState(initial: Partial<StoryUiState>): StoryUiState {
  const value = initial !== null && typeof initial === "object" && !Array.isArray(initial) ? initial : {};
  return {
    phase: value.phase === "chooser" || value.phase === "loading" || value.phase === "loaded"
      || value.phase === "error" || value.phase === "not_found" ? value.phase : DEFAULT_STATE.phase,
    viewTurnNumber: typeof value.viewTurnNumber === "number" && Number.isSafeInteger(value.viewTurnNumber)
      ? value.viewTurnNumber : value.viewTurnNumber === null ? null : DEFAULT_STATE.viewTurnNumber,
    draft: typeof value.draft === "string" ? value.draft : DEFAULT_STATE.draft,
    choiceSelection: Array.isArray(value.choiceSelection)
      ? value.choiceSelection.filter((choice): choice is number => typeof choice === "number" && Number.isSafeInteger(choice) && choice >= 0)
      : DEFAULT_STATE.choiceSelection,
    choiceBaseText: typeof value.choiceBaseText === "string" ? value.choiceBaseText : DEFAULT_STATE.choiceBaseText,
    draftOwnerKey: typeof value.draftOwnerKey === "string" || value.draftOwnerKey === null
      ? value.draftOwnerKey : DEFAULT_STATE.draftOwnerKey,
    draftOwnerTurnNumber: typeof value.draftOwnerTurnNumber === "number" && Number.isSafeInteger(value.draftOwnerTurnNumber)
      ? value.draftOwnerTurnNumber : value.draftOwnerTurnNumber === null ? null : DEFAULT_STATE.draftOwnerTurnNumber,
    requestedInputMode: value.requestedInputMode === "scene" || value.requestedInputMode === "action"
      ? value.requestedInputMode : DEFAULT_STATE.requestedInputMode,
    storyLengthProfileOverride: isStoryLengthProfile(value.storyLengthProfileOverride) ? value.storyLengthProfileOverride : null,
    continuousReading: value.continuousReading === true,
    generationFollowing: value.generationFollowing !== false,
    openingTurnNumber: null,
    message: typeof value.message === "string" || value.message === null ? value.message : DEFAULT_STATE.message
  };
}

function snapshot(state: StoryUiState): StoryUiState {
  return { ...state, choiceSelection: [...state.choiceSelection] };
}

export function createStoryUiModel(initial: Partial<StoryUiState> = {}): StoryUiModel {
  const listeners = new Set<(state: Readonly<StoryUiState>) => void>();
  let state = localInitialState(initial);
  let disposed = false;
  let composerPolicy: "action_only" | "flexible_action" | "flexible_scene" | null = null;

  const publish = (next: StoryUiState) => {
    if (disposed || Object.is(state, next)) return;
    state = next;
    for (const listener of [...listeners]) listener(snapshot(state));
  };

  return {
    get: () => snapshot(state),
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setViewTurnNumber(viewTurnNumber) {
      if (state.viewTurnNumber !== viewTurnNumber) publish({ ...state, viewTurnNumber });
    },
    setOpeningTurnNumber(openingTurnNumber) {
      if (state.openingTurnNumber !== openingTurnNumber) publish({ ...state, openingTurnNumber });
    },
    setContinuousReading(continuousReading) {
      if (typeof continuousReading === "boolean" && state.continuousReading !== continuousReading) {
        publish({ ...state, continuousReading });
      }
    },
    setGenerationFollowing(generationFollowing) {
      if (typeof generationFollowing === "boolean" && state.generationFollowing !== generationFollowing) {
        publish({ ...state, generationFollowing });
      }
    },
    syncComposer(campaignId, acceptedTurnNumber, turnControlStyle) {
      if (!campaignId || !Number.isSafeInteger(acceptedTurnNumber) || acceptedTurnNumber < 0) return;
      const ownerKey = `${campaignId}:${acceptedTurnNumber}`;
      const nextComposerPolicy = turnControlStyle === "flexible_scene"
        ? "flexible_scene"
        : turnControlStyle === "flexible_action" ? "flexible_action" : "action_only";
      const requestedInputMode = turnInputModeForControlStyle(turnControlStyle) === "scene" ? "scene" : "action";
      if (state.draftOwnerKey === ownerKey) {
        if (composerPolicy === nextComposerPolicy) return;
        composerPolicy = nextComposerPolicy;
        if (state.requestedInputMode !== requestedInputMode) publish({ ...state, requestedInputMode });
        return;
      }
      if (state.draftOwnerKey === null && state.draft) {
        composerPolicy = nextComposerPolicy;
        publish({
          ...state,
          draftOwnerKey: ownerKey,
          draftOwnerTurnNumber: acceptedTurnNumber,
          requestedInputMode
        });
        return;
      }
      const selection = createChoiceDraftSelection();
      composerPolicy = nextComposerPolicy;
      publish({
        ...state,
        draft: "",
        choiceSelection: selection.selectedIndexes,
        choiceBaseText: selection.baseText,
        draftOwnerKey: ownerKey,
        draftOwnerTurnNumber: acceptedTurnNumber,
        requestedInputMode,
        storyLengthProfileOverride: null,
        message: null
      });
    },
    setComposerDraft(draft) {
      const selection = createChoiceDraftSelection(draft);
      if (state.draft === draft && !state.choiceSelection.length && state.choiceBaseText === selection.baseText) return;
      state = { ...state, draft, choiceSelection: selection.selectedIndexes, choiceBaseText: selection.baseText };
    },
    restoreComposerDraft(draft) {
      const selection = createChoiceDraftSelection(draft);
      if (state.draft === draft && !state.choiceSelection.length && state.choiceBaseText === selection.baseText) return;
      publish({ ...state, draft, choiceSelection: selection.selectedIndexes, choiceBaseText: selection.baseText });
    },
    setChoiceDraft(selection, draft) {
      const selectedIndexes = selection.selectedIndexes.filter((index) => Number.isSafeInteger(index) && index >= 0);
      if (state.draft === draft && state.choiceBaseText === selection.baseText && state.choiceSelection.join(",") === selectedIndexes.join(",")) return;
      publish({ ...state, draft, choiceBaseText: selection.baseText, choiceSelection: selectedIndexes });
    },
    setRequestedInputMode(requestedInputMode) {
      if (requestedInputMode !== "action" && requestedInputMode !== "scene") return;
      if (state.requestedInputMode !== requestedInputMode) {
        publish({ ...state, requestedInputMode });
      }
    },
    setStoryLengthProfileOverride(storyLengthProfileOverride) {
      if (storyLengthProfileOverride !== null && !isStoryLengthProfile(storyLengthProfileOverride)) return;
      if (state.storyLengthProfileOverride !== storyLengthProfileOverride) publish({ ...state, storyLengthProfileOverride });
    },
    clearComposerDraft() {
      const selection = createChoiceDraftSelection();
      if (!state.draft && !state.choiceSelection.length) return;
      publish({ ...state, draft: "", choiceSelection: selection.selectedIndexes, choiceBaseText: selection.baseText, message: null });
    },
    clearSubmittedComposerDraft(submittedDraft) {
      if (state.draft !== submittedDraft) return;
      const selection = createChoiceDraftSelection();
      publish({ ...state, draft: "", choiceSelection: selection.selectedIndexes, choiceBaseText: selection.baseText, message: null });
    },
    setPhase(phase) {
      if (state.phase !== phase) publish({ ...state, phase });
    },
    setMessage(message) {
      if (state.message !== message) publish({ ...state, message });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
    }
  };
}
