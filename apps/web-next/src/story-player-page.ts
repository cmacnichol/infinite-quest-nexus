import { browserDeviceStorage, createCampaignCastApi, type CampaignCastApi, type ReaderPosition } from "@infinite-quest/client-web";
import { campaignHidesGameData, generationStartFailurePresentation, toggleChoiceDraftSelection, turnInputModeForControlStyle, type CampaignProjection } from "@infinite-quest/client-core";
import type { CampaignSummary, UserProfile } from "@infinite-quest/contracts";
import { mountAppShell } from "./app-shell-lifecycle";
import { createCampaignCharacters } from "./campaign-characters";
import { campaignEditorPath } from "./campaign-editor-model";
import { confirmTurnChange } from "./campaigns/turn-confirmations";
import { leaveFor } from "./navigation/leave";
import { createStoryResumeStore, type StoryResumeStore } from "./navigation/story-resume";
import type { DisplayPreferencesStore } from "./preferences/display-preferences";
import { createStoryPlayerComposition, type StoryPlayerComposition } from "./story-player-composition";
import { createStoryGenerationController, type StoryGenerationStep } from "./story-player-generation";
import { createStoryHistoryController } from "./story-player-history";
import { createStoryIllustrationController } from "./story-player-illustrations";
import { createStoryUiModel } from "./story-player-model";
import { createStoryToolsController } from "./story-player-tools";
import { createStoryPointOfView } from "./story-point-of-view";
import { charactersHashTarget, storyPlayerPath, type StoryRoute } from "./story-route";
import { createContinuousReading } from "./story/continuous-reading";
import { openCorrectionDialog } from "./story/dialogs/correction-dialog";
import { openCurrentStateDialog } from "./story/dialogs/current-state-dialog";
import { mountHistoryDialog, type HistoryDialog } from "./story/dialogs/history-dialog";
import { openAboutDialog, openActivityDialog, openRestartDialog, openWorldDialog } from "./story/dialogs/info-dialogs";
import { openPictureDialog, pictureDescription } from "./story/dialogs/picture-dialog";
import { openRetryDialog } from "./story/dialogs/retry-dialog";
import { mountStateDialog } from "./story/dialogs/state-dialog";
import { sayInOpenDialog } from "./story/dialogs/tool-dialog";
import { exportBrowser, printSnapshot } from "./story/exports";
import { createFailedPromptKeeper, isUnrecoverableAppendFailure } from "./story/failed-prompt";
import type { StartFailure } from "./story/failure-parts";
import { openingAction, type OpeningState } from "./story/reader/opening";
import { mountStoryReader, type ReaderNotice } from "./story/reader/reader";
import type { PictureAction } from "./story/reader/scene-pictures";
import type { ScenePicturesAction, StoryTurn } from "./story/reader/scene";
import { isLeftOver, isNewTurn, isRewriting, isWriting } from "./story/reader/stream-preview";
import { createStoryViewport } from "./story/reader/viewport";
import { mountReadingPanel } from "./story/reading-panel";
import { createReadingPositionController } from "./story/reading-position";
import { applyReadingSettings } from "./story/reading-settings";
import { decideReview, type ReviewDecision } from "./story/review-decision";
import { createSavedDraftController } from "./story/saved-draft";
import { canResolveStoryTextProvider, prepareTurnSubmission, type PreparedStoryTurnSubmission } from "./story/submission";
import { mountComposer } from "./story/ui/composer";
import { DRAFT_LIMIT } from "./story/ui/draft-field";
import type { MountedPage } from "./world-library-page";
import "./story-player.css";

const CAMPAIGN_MENU_TRIGGER = ".app-shell-campaign-menu wa-dropdown > wa-button";
const CHARACTERS_BUTTON = '[data-shell-command="open-characters"]';
/** The pictures decide where the text stands, so the page waits for them a moment before it shows the story. */
const PICTURES_WAIT_MS = 400;
const STEP_FAILED: Readonly<Record<Exclude<StoryGenerationStep, "start">, string>> = {
  follow: "The page lost its connection to this turn. Reload the page to see where it stands.",
  cancel: "The turn could not be cancelled. Try again.",
  review: "Your decision could not be saved. The turn is unchanged.",
  retry: "The attempt could not be started again. Try again.",
  discard: "The attempt could not be discarded. Try again."
};

const storyPlayerMarkup = `
  <main id="main-content" data-page="story-player" aria-busy="true">
    <div class="reading-panel-slot"></div>
    <section class="story-reader"></section>
    <section data-story-dialog-slot></section>
  </main>
`;

export interface StoryPlayerPageOptions {
  /** Test observer; production submission always uses the durable controller. */
  readonly onSubmit?: (submission: PreparedStoryTurnSubmission) => void | Promise<void>;
  readonly displayPreferences?: DisplayPreferencesStore;
  /** Browser navigation preference, kept separate from campaign state. */
  readonly storyResumeStore?: StoryResumeStore;
  /** Test seam: the Characters panel's cast API. Production uses the panel's default client. */
  readonly cast?: CampaignCastApi;
}

function pageElement(root: HTMLElement, selector: string): HTMLElement {
  const element = root.querySelector<HTMLElement>(selector);
  if (!element) throw new Error("The Story Player interface could not be initialized.");
  return element;
}

const isMissing = (error: unknown): boolean => typeof error === "object" && error !== null
  && (("status" in error && error.status === 404) || ("statusCode" in error && error.statusCode === 404));
const latestOf = (projection: Readonly<CampaignProjection>): StoryTurn | null =>
  projection.turns.find((turn) => turn.turnNumber === projection.campaign?.activeTurnNumber) ?? null;
/** Focus cannot stay on it: it is gone, hidden or disabled. */
const isOutOfUse = (control: HTMLElement & { disabled?: boolean }): boolean => !control.isConnected || control.disabled === true || control.closest("[hidden]") !== null;
const inputModeOf = (turn: Pick<StoryTurn, "inputMode">): "action" | "scene" => turn.inputMode === "scene" ? "scene" : "action";

/**
 * The Story page. The parts it shows live in `story/`: the reader, the composer and the dialogs. This file holds what
 * connects them: which turns are on the page, what the player may do now, and where the page stands while it changes.
 */
export function mountStoryPlayerPage(
  root: HTMLElement,
  route: StoryRoute,
  composition: StoryPlayerComposition = createStoryPlayerComposition(),
  options: StoryPlayerPageOptions = {}
): MountedPage {
  const document = root.ownerDocument;
  const view = document.defaultView;
  const shell = mountAppShell(root, storyPlayerMarkup, "story", { displayPreferences: options.displayPreferences });
  const { display, reading } = shell;
  const main = pageElement(root, 'main[data-page="story-player"]');
  const readerRoot = pageElement(root, ".story-reader");
  const dialogSlot = pageElement(root, "[data-story-dialog-slot]");
  const ui = createStoryUiModel({ viewTurnNumber: route.turnNumber });
  const resumeStorage = browserDeviceStorage(view);
  const storyResumeStore = options.storyResumeStore ?? createStoryResumeStore(resumeStorage);

  let campaigns: readonly CampaignSummary[] = [];
  let selectedCampaign: CampaignSummary | null = null;
  let projection: Readonly<CampaignProjection> = composition.campaignStore.store.get();
  let autoSubmitTurnChoices = false;
  let canBeginStory = false;
  let disposed = false;
  /** The story has been shown once. From then on a reload leaves it on the page. */
  let opened = false;
  /** A turn is on its way to the server, or the page still asks whether one is. */
  let sending = false;
  let request: AbortController | null = null;
  let submittedDraft: string | null = null;
  /** What was last sent to write a turn again. It is offered once more when that did not work out. */
  let retried: Readonly<{ turnId: string; action: string }> | null = null;
  let notice: ReaderNotice | null = null;
  /** Why the last text was not sent. It is shown where it was sent from: the composer, the opening or the retry dialog. */
  let startFailure: StartFailure | null = null;
  let sendsFromDialog = false;
  let resumePosition: ReaderPosition | null = null;
  let reviewDecisionInFlight = false;
  let reviewDecisionError: string | null = null;

  /** The control that opens the campaign menu. Dialogs that were chosen there return focus to it. */
  const campaignMenuTrigger = (): HTMLElement | null => root.querySelector<HTMLElement>(CAMPAIGN_MENU_TRIGGER);
  const holdsFocus = (element: HTMLElement): boolean => { const { activeElement } = document; return Boolean(activeElement) && element.contains(activeElement); };
  const lostFocus = (): boolean => { const active = document.activeElement as HTMLElement | null; return !active || active === document.body || isOutOfUse(active); };

  // --- What is on the page ---

  const history = createStoryHistoryController({
    campaigns: composition.api.campaigns, readerHistory: composition.readerHistory, campaignStore: composition.campaignStore, model: ui
  });
  const continuous = createContinuousReading(composition.readerHistory, () => {
    // Scenes are added above or below. The one being read stays where it is.
    const turnNumber = currentTurn()?.turnNumber ?? 0;
    const scene = reader.scene(turnNumber);
    if (scene) viewport.keepTop(scene, render, () => reader.scene(turnNumber)); else render();
  });
  const illustrations = createStoryIllustrationController({
    illustrations: composition.illustrations, idFactory: composition.idFactory, delay: composition.delay
  });
  const latestTurnNumber = (): number => projection.campaign?.activeTurnNumber ?? 0;
  /**
   * A new turn has a page of its own after the latest one, from its first word on. In continuous reading it is written below
   * the others instead, and the first turn of a story below the opening.
   */
  const newTurnNumber = ({ campaign, generation }: Readonly<CampaignProjection> = projection): number | null =>
    !ui.get().continuousReading && campaign !== null && campaign.activeTurnNumber > 0 && isNewTurn(generation) ? campaign.activeTurnNumber + 1 : null;
  const viewsNewTurn = (): boolean => newTurnNumber() !== null && ui.get().viewTurnNumber === newTurnNumber();
  const lastTurnNumber = (): number => newTurnNumber() ?? latestTurnNumber();
  const shownTurns = (): readonly StoryTurn[] => {
    if (viewsNewTurn()) return [];
    if (ui.get().continuousReading && continuous.turns().length) return continuous.turns();
    const turn = history.turn(ui.get().viewTurnNumber ?? latestTurnNumber()) ?? latestOf(projection);
    return turn ? [turn] : [];
  };
  const currentTurn = (): StoryTurn | null => {
    const shown = shownTurns();
    return shown.find((turn) => turn.turnNumber === ui.get().viewTurnNumber) ?? shown.at(-1) ?? null;
  };
  const currentTurnNumber = (): number => currentTurn()?.turnNumber ?? newTurnNumber() ?? 0;
  /** The page ends with the latest turn, so the story can be continued here. */
  const viewsLatest = (): boolean => projection.campaign !== null && (shownTurns().at(-1)?.turnNumber ?? 0) === latestTurnNumber();
  /** The turn that a generation writes belongs on this page. */
  const viewsWritten = (): boolean => newTurnNumber() === null ? viewsLatest() : viewsNewTurn();
  const composerCampaign = (): CampaignSummary | null =>
    projection.campaign !== null && selectedCampaign?.id === projection.campaign.id ? selectedCampaign : null;
  const canContinue = (): boolean => viewsLatest() && projection.generation === null && !sending;
  /** A failed or recovered generation blocks sending, not writing. */
  const canWriteDraft = (): boolean => viewsLatest()
    && (projection.generation === null || isLeftOver(projection.generation) || projection.generation.result.state === "failed");
  /** The turn that a generation writes. */
  const writtenTurnNumber = (): number =>
    latestTurnNumber() + (projection.generation?.operation.operationKind === "replace_latest" ? 0 : 1);

  // --- The parts ---

  const reader = mountStoryReader(readerRoot, { picture: changePicture, pictures: changePictures }, () => follow());
  const viewport = createStoryViewport(view, reader.inset, onReaderScroll);
  const readingPanel = mountReadingPanel(pageElement(root, ".reading-panel-slot"), reading, () => keepingPlace(() => {
    main.toggleAttribute("data-reading-panel-open", readingPanel.isOpen());
    render();
  }));
  const composer = mountComposer(document, {
    draft: (text) => { failedPrompts.forget(projection.campaign?.id); ui.setComposerDraft(text); drafts.changed(draftText()); render(); },
    clearDraft: () => { failedPrompts.forget(projection.campaign?.id); ui.clearComposerDraft(); drafts.changed(draftText()); render(); },
    mode: (mode) => { ui.setRequestedInputMode(mode); if (ui.get().draft.trim()) drafts.changed(draftText()); },
    choose: chooseSuggestion,
    length: (profile) => ui.setStoryLengthProfileOverride(profile),
    continueStory: () => { void submitComposer(); },
    retryTurn: openRetry,
    resolveDraft: (decision) => { drafts.resolve(decision); composer.focusDraft(); }
  });
  reader.composerRoot.append(composer.element);

  const failedPrompts = createFailedPromptKeeper(composition);
  const draftText = () => { const { draft, requestedInputMode } = ui.get(); return { text: draft, inputMode: requestedInputMode === "scene" ? "scene" as const : "action" as const }; };
  const restoreDraft = (text: string, inputMode: "action" | "scene"): void => {
    const style = composerCampaign()?.turnControlStyle;
    ui.setRequestedInputMode(style === "flexible_action" ? inputMode : turnInputModeForControlStyle(style));
    ui.restoreComposerDraft(text);
  };
  const drafts = createSavedDraftController({
    store: composition.actionDrafts,
    createId: () => composition.idFactory.create(),
    now: () => new Date(composition.clock.now()).toISOString(),
    base: () => projection.campaign === null ? null : { turnId: latestOf(projection)?.id ?? null, turnNumber: latestTurnNumber() },
    busy: () => projection.generation !== null && projection.generation.result.state !== "failed" && !isLeftOver(projection.generation),
    unsettledAction: () => projection.generation === null ? null : failedPrompts.text(),
    acceptedAction: (turnNumber) => history.turn(turnNumber)?.action ?? null,
    current: draftText,
    restore: (draft) => restoreDraft(draft.text, draft.inputMode),
    onExpired: () => ui.setMessage("An older action draft expired after the local retention period."),
    onChange: () => render()
  });
  const positions = createReadingPositionController({
    store: composition.readerPositions,
    // While a turn is being written the page moves by itself, so its place is not the reader's own.
    capture: () => opened && projection.generation === null ? viewport.position(reader.scenes()) : null
  });

  const castApi = options.cast ?? createCampaignCastApi();
  const pointOfView = createStoryPointOfView(document, {
    load: (campaignId) => castApi.pointOfView(campaignId),
    scope: () => {
      const { campaign, generation } = projection;
      return campaign === null ? null : {
        campaignId: campaign.id,
        storyteller: composerCampaign()?.turnControlStyle === "flexible_scene",
        hasAcceptedTurn: campaign.activeTurnNumber > 0,
        generating: generation !== null,
        replacing: generation?.operation.operationKind === "replace_latest",
        latestTurnCharacterId: latestOf(projection)?.pointOfViewCharacterId ?? null
      };
    },
    onChange() {
      if (disposed) return;
      const { choiceSelection, choiceBaseText } = ui.get();
      // A choice selected for the turn's own character is not sent for another. What the player typed stays.
      if (choiceSelection.length && pointOfView.control()?.view.choicesVisible === false) {
        ui.setChoiceDraft({ baseText: choiceBaseText, selectedIndexes: [] }, choiceBaseText);
        drafts.changed(draftText());
      } else render();
    },
    onOpenCharacter: (characterId, opener, fleshOut) => openCharacters(characterId, opener, fleshOut)
  });

  const generation = createStoryGenerationController({
    workflow: composition.workflow,
    campaignStore: composition.campaignStore,
    idFactory: composition.idFactory,
    currentCampaign: () => projection.campaign,
    onSubmitted(run, submission) {
      const { campaign } = projection;
      if (run.operationKind !== "append" || run.campaignId !== campaign?.id) return;
      failedPrompts.keep({
        campaignId: campaign.id, expectedTurnNumber: campaign.activeTurnNumber + 1, generationId: run.jobId,
        action: submission.action, requestedInputMode: submission.requestedInputMode
      });
    },
    onCompleted(result) {
      if (submittedDraft !== null) ui.clearSubmittedComposerDraft(submittedDraft);
      submittedDraft = null;
      failedPrompts.forget(result.campaignId);
      const turn = latestOf(projection);
      if (turn) illustrations.accept(turn);
      void pointOfView.accepted();
    },
    onError(error, step) {
      if (disposed) return;
      const campaignId = projection.campaign?.id;
      if (step !== "start") ui.setMessage(STEP_FAILED[step]);
      else if (campaignId) startFailure = { ...generationStartFailurePresentation(error), campaignId };
      void pointOfView.refresh();
    }
  });

  const tools = createStoryToolsController({
    campaigns: composition.api.campaigns,
    generation,
    meta: composition.api.meta,
    completeHistory: async () => {
      const before = projection;
      const result = await history.complete();
      const { campaign, syncToken } = projection;
      if (disposed || before.campaign === null || campaign?.id !== before.campaign.id || campaign.activeTurnNumber !== before.campaign.activeTurnNumber
        || syncToken !== before.syncToken || result.campaignId !== campaign.id || result.nextCursor !== null) {
        throw new Error("Story history changed before the operation completed.");
      }
    },
    readableExport: async (campaignId, format) => ({ body: await (await composition.api.campaigns.readableExport(campaignId, format)).text() }),
    printSnapshot: async () => {
      const { campaign, syncToken } = projection;
      if (campaign === null) throw new Error("Story campaign is unavailable.");
      const { segments } = await composition.illustrations.segments(campaign.id, request?.signal);
      if (disposed || projection.campaign?.id !== campaign.id || projection.campaign.activeTurnNumber !== campaign.activeTurnNumber || projection.syncToken !== syncToken) {
        throw new Error("Story illustrations changed before printing completed.");
      }
      return printSnapshot(campaign.title, projection.turns, segments);
    },
    browser: exportBrowser(document),
    copyText: async (text) => {
      const clipboard = view?.navigator?.clipboard;
      if (!clipboard) throw new Error("Clipboard access is unavailable.");
      await clipboard.writeText(text);
    },
    onActivity: () => activityDialog?.update(),
    current: () => {
      const { campaign } = projection;
      return campaign === null ? null : {
        campaignId: campaign.id,
        campaignTitle: campaign.title,
        syncToken: projection.syncToken,
        activeTurnNumber: campaign.activeTurnNumber,
        generationActive: projection.generation !== null,
        viewTurnNumber: viewsLatest() ? campaign.activeTurnNumber : currentTurn()?.turnNumber ?? null,
        // Continuous reading can show turns that were never opened one by one.
        turns: [...new Map([...continuous.turns(), ...history.turns()].map((turn) => [turn.turnNumber, turn])).values()]
          .map(({ id, turnNumber, action }) => ({ id, turnNumber, action }))
      };
    },
    reload: () => load().then(openPendingCharacters),
    navigate: (campaignId) => { if (view) view.location.href = storyPlayerPath(campaignId); },
    confirm: (kind, target) => confirmTurnChange(document, kind, Number(kind === "undo-latest" ? target.activeTurnNumber : target.turnNumber)),
    onError: () => {
      const text = "Story operation could not be completed. Your current view and draft are unchanged.";
      if (!disposed && !sayInOpenDialog(dialogSlot, text)) ui.setMessage(text);
    }
  });

  // --- Drawing ---

  const tell = (text: string, action?: ReaderNotice["action"]): void => { notice = action ? { text, action } : { text }; };
  const composerShown = (): boolean => opened && ui.get().phase !== "not_found" && latestTurnNumber() > 0 && canWriteDraft();

  function openingState(): OpeningState | null {
    const { phase, message } = ui.get();
    if (phase === "chooser") return { kind: "chooser", campaigns: campaigns.filter((campaign) => campaign.status !== "archived") };
    if (phase === "not_found" || (phase === "error" && !opened)) return { kind: phase, message };
    if (!opened) return { kind: "loading" };
    if (latestTurnNumber() > 0) return null;
    if (!projection.world) return { kind: "error", message: "The world of this campaign is unavailable." };
    return { kind: "begin", world: projection.world, hasProvider: canBeginStory, writing: projection.generation !== null };
  }

  function noticeState(): ReaderNotice | null {
    const { phase, message } = ui.get();
    if (!opened || phase === "not_found") return null;
    if (phase === "error") return { text: message ?? "The story could not be loaded again.", action: { action: "retry-story", label: "Retry" } };
    if (message !== null && !composerShown()) return { text: message };
    if (notice) return notice;
    if (projection.generation === null || viewsWritten()) return null;
    return {
      text: isWriting(projection.generation) ? `Turn ${writtenTurnNumber()} is being written.` : `Turn ${writtenTurnNumber()} needs your attention.`,
      action: { action: "jump-to-latest", label: "Go to the latest turn" }
    };
  }

  let commandsDrawn = "", watched = "";
  function render(): void {
    if (disposed) return;
    const state = ui.get();
    const { campaign } = projection;
    const readable = opened && state.phase !== "not_found" && campaign !== null;
    const shown = readable ? shownTurns() : [];
    const latest = latestTurnNumber();
    const onWritten = viewsWritten();
    const drawn = projection.generation;
    illustrations.write(drawn?.jobId ?? null, drawn !== null && isWriting(drawn));
    const pictures = illustrations.get();
    // A new turn has no setting of its own yet.
    const artwork = campaign !== null && (display.get().artworkByCampaign[campaign.id] ?? true);
    const writesPictures = readable && onWritten && drawn !== null && pictures.config?.enabled === true && pictures.status !== "disabled" && artwork;
    const writesDraft = canWriteDraft();
    const mayContinue = canContinue();
    const selector = pointOfView.control();

    shell.setStoryContext(campaign?.id ?? null);
    main.setAttribute("aria-busy", String(state.phase === "loading"));
    main.toggleAttribute("data-following", drawn !== null && onWritten && state.generationFollowing);
    reader.update({
      bar: readable ? { title: campaign.title, turnNumber: currentTurnNumber(), latestTurnNumber: lastTurnNumber(), openingTurnNumber: state.openingTurnNumber, readingPanelOpen: readingPanel.isOpen() } : null,
      opening: openingState(),
      openingFailure: opened && latest === 0 && drawn === null ? startFailure : null,
      scenes: shown.map((turn) => ({
        turn, latest: turn.turnNumber === latest, titled: state.continuousReading, locked: drawn !== null,
        rewriting: turn.turnNumber === latest && isRewriting(drawn), illustrations: pictures,
        picturesVisible: display.artworkVisible(campaign!.id, turn.id)
      })),
      pictureColumn: writesPictures || (campaign !== null && pictures.segments.length > 0
        && (viewsNewTurn() ? artwork : shown.some((turn) => display.artworkVisible(campaign.id, turn.id)))),
      group: readable && state.continuousReading ? continuous.group() : null,
      preview: { generation: readable && onWritten ? drawn : null, turnNumber: writtenTurnNumber(), following: state.generationFollowing, illustrations: pictures, picturesVisible: writesPictures },
      recovery: { generation: readable && onWritten ? drawn : null, decisionInFlight: reviewDecisionInFlight, decisionError: reviewDecisionError },
      notice: noticeState(),
      earlierThan: readable && latest > 0 && !onWritten && drawn === null ? latest : null,
      composerVisible: composerShown()
    });
    applyReadingSettings(readerRoot, reading.get());

    const saved = drafts.status();
    composer.update({
      draft: {
        ownerKey: state.draftOwnerKey ?? "story-empty",
        value: state.draft,
        disabled: !writesDraft,
        ...(selector ? { placeholder: selector.view.placeholder } : {}),
        saved: saved === "saving" ? "Saving draft…" : saved === "saved" ? "Draft saved on this device" : saved === "failed" ? "Draft not saved" : ""
      },
      input: { style: composerCampaign()?.turnControlStyle ?? "action_only", value: state.requestedInputMode, disabled: !writesDraft },
      choices: {
        // The choices were written for the character who led that turn.
        choices: selector?.view.choicesVisible === false ? [] : latestOf(projection)?.choices ?? [],
        selected: state.choiceSelection,
        disabled: !mayContinue,
        sendsAtOnce: autoSubmitTurnChoices
      },
      length: { campaignDefault: composerCampaign()?.storyLengthProfile ?? "standard", override: state.storyLengthProfileOverride, disabled: !writesDraft },
      pointOfView: selector?.element ?? null,
      conflict: drafts.conflict(),
      canContinue: mayContinue,
      canRetry: mayContinue && latestOf(projection) !== null,
      status: state.message,
      failure: sendsFromDialog || drawn !== null ? null : startFailure
    });

    const missing = campaign === null;
    const commands = [
      { id: "open-characters", label: "Characters", disabled: missing, ownButton: true },
      { id: "open-world-setup", label: "Current World Setup", disabled: missing },
      { id: "edit-campaign-state", label: "Edit Campaign State", disabled: missing || drawn !== null },
      { id: "open-campaign-settings", label: "Campaign settings", disabled: missing },
      { id: "open-campaign-history", label: "Turn History & State", disabled: missing },
      { id: "open-activity", label: "Activity Log", disabled: missing },
      { id: "open-about", label: "About", disabled: missing },
      { id: "export-markdown", label: "Export Markdown", disabled: missing },
      { id: "export-html", label: "Export HTML", disabled: missing },
      { id: "export-pdf", label: "Print PDF + images", disabled: missing }
    ];
    const nextCommands = JSON.stringify(commands);
    if (nextCommands !== commandsDrawn) {
      commandsDrawn = nextCommands;
      shell.setCampaignCommands(commands, runCampaignCommand);
    }
    const nextWatched = shown.map((turn) => turn.id);
    if (nextWatched.join() !== watched) { watched = nextWatched.join(); illustrations.watch(nextWatched); }
  }

  // --- Where the page stands ---

  /** Runs a change that can move the text, and keeps the text in its place. */
  function keepingPlace(change: () => void): void {
    if (!opened) { change(); return; }
    viewport.keepText(reader.texts, change);
    follow();
  }
  /** Shows the end of the text that is being written. */
  function follow(): void {
    if (opened && projection.generation !== null && viewsWritten() && ui.get().generationFollowing) viewport.showEnd(reader.preview);
  }
  /** Shows the beginning of a turn, or the end of the new one while the reader follows it. */
  function reveal(turn: HTMLElement): void {
    viewport.reveal(turn);
    if (viewsNewTurn()) follow();
  }
  function onReaderScroll(): void {
    if (disposed || !opened) return;
    const { continuousReading, generationFollowing, viewTurnNumber } = ui.get();
    if (projection.generation !== null && isWriting(projection.generation) && viewsWritten() && generationFollowing) ui.setGenerationFollowing(false);
    if (continuousReading) {
      const turnNumber = viewport.position(reader.scenes())?.turnNumber;
      if (turnNumber !== undefined && turnNumber !== viewTurnNumber) ui.setViewTurnNumber(turnNumber);
    }
    positions.changed();
  }
  const focusScene = (turnNumber: number): void => {
    const scene = reader.scene(turnNumber);
    if (scene) { reveal(scene); scene.focus({ preventScroll: true }); }
  };
  /** The address named a turn. Once the reader goes on, a reload must not go back to it. */
  const leaveRouteTurn = (): void => {
    if (route.turnNumber !== null && route.campaignId !== null && view?.location?.search) view.history?.replaceState(null, "", storyPlayerPath(route.campaignId) + (view.location.hash ?? ""));
  };

  let navigation = 0;
  async function openTurn(turnNumber: number): Promise<boolean> {
    const current = ++navigation;
    notice = resumePosition = null;
    ui.setMessage(null);
    const reads = ui.get().continuousReading;
    if (turnNumber === newTurnNumber() || (reads && reader.scene(turnNumber))) {
      history.cancelOpening();
      ui.setViewTurnNumber(turnNumber);
    } else {
      if (!await history.open(turnNumber)) {
        if (!disposed && current === navigation) { tell(`Turn ${turnNumber} could not be opened. Your current scene is unchanged.`); render(); }
        return false;
      }
      const turn = history.turn(turnNumber);
      if (reads && turn) continuous.start(projection, turn);
    }
    leaveRouteTurn();
    render();
    const scene = reader.scene(turnNumber);
    if (scene && reads) viewport.showStart(scene); else if (scene) reveal(scene);
    positions.opened();
    return true;
  }
  /** Previous, Next and the like. Focus moves on when the button that was used is no longer of use. */
  const goTo = (turnNumber: number, button: HTMLElement): void => {
    void openTurn(turnNumber).then((shown) => { if (shown && !disposed && isOutOfUse(button)) focusScene(turnNumber); });
  };
  const loadScenes = (direction: "older" | "newer", button: HTMLElement): void => {
    const turnNumber = shownTurns().at(direction === "older" ? 0 : -1)?.turnNumber ?? 0;
    void continuous.load(direction).then(() => { if (!disposed && isOutOfUse(button)) reader.scene(turnNumber)?.focus({ preventScroll: true }); });
  };

  /** Opens the turn where the reader left off. False when it is not there any more. */
  async function openPosition(position: ReaderPosition): Promise<boolean> {
    const latest = latestTurnNumber();
    let trouble = "";
    if (position.turnNumber > latest) trouble = "That saved turn is no longer available.";
    else if (!await history.open(position.turnNumber)) trouble = "That saved turn could not be opened.";
    else if (history.turn(position.turnNumber)?.id !== position.turnId) trouble = "That saved turn has been replaced.";
    if (disposed) return false;
    if (trouble) {
      ui.setViewTurnNumber(latest);
      tell(`${trouble} Showing the latest accepted turn.`);
      return false;
    }
    if (position.turnNumber < latest) tell(`Resumed reading at Turn ${position.turnNumber}.`, { action: "jump-to-latest", label: "Go to the latest turn" });
    return true;
  }
  const restorePlace = ({ turnNumber, offsetRatio }: ReaderPosition): void => {
    const scene = reader.scene(turnNumber);
    // At the very beginning the page can stay at its top, with the header in view.
    if (scene && (offsetRatio > 0 || reader.scenes()[0] !== scene)) viewport.restore(scene, offsetRatio);
  };
  const resumeReading = async (): Promise<void> => {
    const position = resumePosition;
    if (!position) return;
    notice = resumePosition = null;
    const found = await openPosition(position);
    if (disposed) return;
    const turn = currentTurn();
    if (ui.get().continuousReading && turn) continuous.start(projection, turn);
    render();
    if (found) restorePlace(position);
  };

  /** A turn was accepted. Whoever followed it goes to its beginning; whoever read something else is left in peace. */
  function showFinishedTurn(turnNumber: number, wasReplaced: boolean, apply: (selected: number) => void): void {
    const before = ui.get();
    const wasOnWritten = viewsWritten(), hadOwnPage = viewsNewTurn();
    const readTurn = currentTurn()?.turnNumber ?? turnNumber;
    const hadFocus = holdsFocus(reader.preview);
    const written = reader.preview.querySelector<HTMLElement>(".story-scene-text");
    const sceneText = () => reader.scene(turnNumber)?.querySelector<HTMLElement>(".story-scene-text") ?? null;
    reader.flush();
    if (hadOwnPage) {
      // Nothing else is on the page, so the text stays where it is. Only whoever followed it past its beginning goes back there.
      const goesBack = before.generationFollowing && written !== null && viewport.isReading(written);
      if (written && !goesBack && !reader.preview.hidden) viewport.keepTop(written, () => apply(turnNumber), sceneText);
      else {
        apply(turnNumber);
        const scene = reader.scene(turnNumber);
        if (scene) viewport.reveal(scene);
      }
    } else if (!wasOnWritten || (!before.generationFollowing && !wasReplaced && !(written && viewport.isReading(written)) && latestTurnNumber() > 0)) {
      tell(`Turn ${turnNumber} is ready.`, { action: "jump-to-latest", label: `Read Turn ${turnNumber}` });
      viewport.keepText(reader.scenes, () => apply(readTurn));
    } else if (!before.generationFollowing && written && viewport.isReading(written)) viewport.keepTop(written, () => apply(turnNumber), sceneText);
    else {
      apply(turnNumber);
      const scene = reader.scene(turnNumber);
      if (scene) viewport.showStart(scene);
    }
    if (hadFocus) reader.scene(turnNumber)?.focus({ preventScroll: true });
    positions.opened();
  }

  // --- Writing ---

  const submit = async (work: () => Promise<boolean>): Promise<boolean> => {
    if (sending) return false;
    sending = true;
    notice = resumePosition = startFailure = null;
    ui.setMessage(null);
    ui.setGenerationFollowing(true);
    render();
    try {
      const accepted = await work();
      if (accepted) leaveRouteTurn();
      return accepted;
    } finally {
      sending = false;
      render();
      follow();
    }
  };
  async function submitComposer(): Promise<void> {
    const { draft, requestedInputMode, storyLengthProfileOverride } = ui.get();
    if (!canContinue() || !draft.trim()) { composer.focusDraft(); return; }
    const submission = prepareTurnSubmission(draft, requestedInputMode, storyLengthProfileOverride);
    const pointOfViewCharacterId = pointOfView.submissionId();
    submittedDraft = submission.action;
    void drafts.flush();
    try {
      const accepted = await submit(() => generation.submitAppend({ ...submission, ...(pointOfViewCharacterId ? { pointOfViewCharacterId } : {}) }));
      if (disposed) return;
      if (accepted) { ui.setStoryLengthProfileOverride(null); await options.onSubmit?.(submission); }
      else if (!startFailure && !ui.get().message) ui.setMessage("Story generation could not be started. Your accepted turns are unchanged.");
    } catch {
      if (!disposed) ui.setMessage("Story generation could not be started. Your draft is preserved.");
    }
  }
  function beginStory(): void {
    if (!projection.world || !canContinue()) return;
    submittedDraft = null;
    const submission = prepareTurnSubmission(openingAction(projection.world), turnInputModeForControlStyle(selectedCampaign?.turnControlStyle), null, "opening_action");
    void submit(() => generation.submitAppend(submission));
  }
  function chooseSuggestion(index: number): void {
    const turn = latestOf(projection);
    if (!turn || !canContinue()) return;
    const { draft, choiceBaseText, choiceSelection } = ui.get();
    const result = toggleChoiceDraftSelection({ baseText: choiceBaseText, selectedIndexes: [...choiceSelection] }, turn.choices, index, draft, DRAFT_LIMIT);
    if (result.overLimit) { ui.setMessage("That suggestion would exceed the 12,000-character prompt limit."); return; }
    ui.setChoiceDraft(result.selection, result.text);
    drafts.changed(draftText());
    if (result.selected && autoSubmitTurnChoices) void submitComposer();
  }
  function openRetry(opener: HTMLElement): void {
    const turn = latestOf(projection);
    if (!turn || !canContinue()) return;
    openRetryDialog(dialogSlot, opener, {
      turnNumber: turn.turnNumber,
      action: retried?.turnId === turn.id ? retried.action : (selectedCampaign && failedPrompts.unsentRewrite(selectedCampaign.id, turn.id)) ?? turn.action,
      leader: pointOfView.latestLeader(),
      campaignLength: composerCampaign()?.storyLengthProfile ?? "standard",
      submit: async (action, length) => {
        // The text in the composer is not the one that is sent here, so it stays there afterwards.
        submittedDraft = null;
        retried = { turnId: turn.id, action };
        // The campaign may have changed its style since, and older turns may name sources that are not accepted any more.
        const style = composerCampaign()?.turnControlStyle;
        const source = turn.inputModeSource === "auto" || turn.inputModeSource === "fallback" ? "explicit" : turn.inputModeSource;
        const submission = prepareTurnSubmission(action, !style || style === "flexible_action" ? inputModeOf(turn) : turnInputModeForControlStyle(style), length, source);
        sendsFromDialog = true;
        const accepted = await submit(() => tools.retryLatest(turn.id, submission)).finally(() => { sendsFromDialog = false; });
        if (!accepted) {
          const failure = startFailure;
          startFailure = null;
          return failure ?? false;
        }
        pointOfView.followLatestTurn();
        await options.onSubmit?.(submission);
        return true;
      },
      onClose: () => { if (projection.generation !== null && lostFocus()) reader.preview.focus({ preventScroll: true }); }
    });
  }
  const restoreFailedPrompt = (): void => {
    if (ui.get().draft.trim()) return;
    const prompt = failedPrompts.take(projection.campaign);
    if (!prompt) return;
    submittedDraft = null;
    restoreDraft(prompt.action, prompt.requestedInputMode);
  };
  const syncComposer = (): void => {
    if (projection.campaign) ui.syncComposer(projection.campaign.id, latestTurnNumber(), composerCampaign()?.turnControlStyle ?? "action_only");
  };
  const refreshCampaign = async (): Promise<void> => {
    const campaignId = projection.campaign?.id;
    if (!campaignId) return;
    try {
      const sync = await composition.api.generation.syncStatus(campaignId);
      if (!disposed && projection.campaign?.id === campaignId) composition.campaignStore.load(sync);
    } catch {
      // The decision's own message already says what is uncertain.
    }
  };
  const sendDecision = (decision: ReviewDecision): void => {
    const review = projection.generation?.review?.summary;
    if (!review || reviewDecisionInFlight) return;
    reviewDecisionInFlight = true;
    reviewDecisionError = null;
    ui.setGenerationFollowing(true);
    render();
    void decideReview(generation, review, decision, refreshCampaign).then((error) => { reviewDecisionError = error; }).finally(() => {
      reviewDecisionInFlight = false;
      render();
    });
  };

  // --- Pictures ---

  function changePicture(action: PictureAction, segmentId: string, opener: HTMLElement): void {
    const { segments, shown } = illustrations.get();
    const segment = segments.find((item) => item.id === segmentId);
    if (!segment) return;
    if (action === "retry") void illustrations.retryJob(segmentId);
    else openPictureDialog(dialogSlot, opener, pictureDescription(segment, shown[segmentId]), {
      describe: () => illustrations.describe(segmentId),
      submit: (description) => illustrations.regenerate(segmentId, description)
    });
  }
  function changePictures(action: ScenePicturesAction, turnId: string): void {
    const campaignId = projection.campaign?.id;
    if (!campaignId) return;
    if (action === "show" || action === "hide") {
      const visible = action === "show";
      // Back to the campaign's own setting when that says the same.
      const usual = display.get().artworkByCampaign[campaignId] ?? true;
      display.setTurnArtwork(campaignId, turnId, usual === visible ? null : visible);
    } else if (action === "generate-missing") void illustrations.generateMissing(turnId);
    else if (action === "rebuild") void illustrations.rebuild(turnId);
    else if (action === "rematch") void illustrations.rematch(turnId);
    else if (action === "provenance") void illustrations.loadProvenance(turnId);
    else void illustrations.load(campaignId);
  }

  // --- Dialogs ---

  let historyDialog: HistoryDialog | null = null;
  let restartDialog: ReturnType<typeof openRestartDialog> | null = null;
  let stateDialog: ReturnType<typeof mountStateDialog> | null = null;
  let currentStateDialog: ReturnType<typeof openCurrentStateDialog> | null = null;
  let activityDialog: ReturnType<typeof openActivityDialog> | null = null;
  const inspectState = (turnNumber: number, opener: HTMLElement): void => {
    stateDialog ??= mountStateDialog(dialogSlot, {
      load: tools.openTurnState,
      hidesGameData: () => campaignHidesGameData(composerCampaign()?.turnControlStyle ?? projection.campaign?.turnControlStyle)
    });
    void stateDialog.open(turnNumber, opener);
  };
  const openHistory = (opener: HTMLElement | null): void => {
    historyDialog ??= mountHistoryDialog(dialogSlot, {
      search: async (q, before, signal) => composition.readerHistory.searchHistory(projection.campaign!.id, { q, before, limit: 50 }, signal),
      selected: () => currentTurn()?.turnNumber ?? null,
      latest: latestTurnNumber,
      locked: () => projection.generation !== null,
      choose: openTurn,
      read: focusScene,
      inspect: inspectState,
      restart: (turnNumber, button) => {
        restartDialog = openRestartDialog(dialogSlot, button, {
          turnNumber,
          generating: () => projection.generation !== null,
          restart: async (operation) => {
            const done = await tools.restartFromTurn(turnNumber, operation);
            if (done) historyDialog?.close();
            return done;
          },
          onClose: () => { restartDialog = null; }
        });
      }
    });
    historyDialog.open(opener);
  };
  const editResponse = (opener: HTMLElement): void => {
    const turn = latestOf(projection);
    if (!turn) return;
    openCorrectionDialog(dialogSlot, opener, {
      turnNumber: turn.turnNumber,
      load: () => tools.openNarrationCorrection(turn.id),
      save: (correction, narration) => tools.saveNarrationCorrection(correction.turnId, {
        narration, expectedCorrectionRevision: correction.correctionRevision, expectedActiveTurnNumber: latestTurnNumber(), source: "user_edit"
      })
    });
  };
  const editCurrentState = (opener: HTMLElement | null): void => {
    currentStateDialog = openCurrentStateDialog(dialogSlot, opener, {
      load: tools.openCurrentState,
      save: tools.saveCurrentState,
      reload: async () => {
        const campaignId = projection.campaign?.id;
        if (!campaignId) return null;
        const [state, sync] = await Promise.all([tools.openCurrentState(), composition.api.generation.syncStatus(campaignId)]);
        if (disposed || state === null || projection.campaign?.id !== campaignId) return null;
        composition.campaignStore.load(sync);
        return state;
      },
      generating: () => projection.generation !== null,
      turnControlStyle: () => composerCampaign()?.turnControlStyle ?? projection.campaign?.turnControlStyle,
      onClose: () => { currentStateDialog = null; }
    });
  };
  const openCampaignSettings = (campaignId: string): void => {
    const returnTo = storyPlayerPath(campaignId, viewsLatest() ? undefined : currentTurn()?.turnNumber);
    leaveFor(document, `${campaignEditorPath(campaignId, "story")}?${new URLSearchParams({ returnTo })}`);
  };
  const exportStory = async (work: () => Promise<boolean>, activity: Parameters<typeof tools.recordActivity>[0], message: string): Promise<void> => {
    if (!await work() || disposed) return;
    tools.recordActivity(activity, { campaignId: projection.campaign?.id });
    ui.setMessage(message);
  };

  function runCampaignCommand(id: string): void {
    const { campaign } = projection;
    if (disposed || !campaign) return;
    // The Characters panel returns focus to its own button.
    if (id === "open-characters") { openCharacters(null, root.querySelector<HTMLElement>(CHARACTERS_BUTTON)); return; }
    const opener = campaignMenuTrigger();
    opener?.focus();
    if (id === "open-world-setup") openWorldDialog(dialogSlot, opener, projection.world);
    else if (id === "edit-campaign-state") { if (projection.generation === null) editCurrentState(opener); }
    else if (id === "open-campaign-settings") openCampaignSettings(campaign.id);
    else if (id === "open-campaign-history") openHistory(opener);
    else if (id === "open-activity") activityDialog = openActivityDialog(dialogSlot, opener, { records: tools.activity, copy: tools.copyActivityDiagnostics, clear: tools.clearActivity });
    else if (id === "open-about") openAboutDialog(dialogSlot, opener, tools.about);
    else if (id === "export-markdown") void exportStory(tools.exportMarkdown, "markdown_export_downloaded", "Markdown export downloaded.");
    else if (id === "export-html") void exportStory(tools.exportStandaloneHtml, "html_export_downloaded", "Standalone HTML export downloaded.");
    else if (id === "export-pdf") void exportStory(tools.printStory, "story_print_prepared", "Print dialog opened.");
  }

  // --- Characters ---

  /**
   * The `#characters` deep link, read before the first load so a failed load and a Retry still honour it.
   * It is consumed (the hash removed) once the panel shows the list or a page by any route, so a later reload does not reopen it.
   * Until then every load tries again.
   */
  let pendingCharactersTarget = charactersHashTarget(view?.location?.hash ?? "");
  function openPendingCharacters(): void {
    const target = pendingCharactersTarget;
    if (disposed || target === null || !projection.campaign) return;
    openCharacters(target === "starting" ? "starting" : null, root.querySelector<HTMLElement>(CHARACTERS_BUTTON));
  }
  const consumePendingCharacters = (): void => {
    if (pendingCharactersTarget === null) return;
    pendingCharactersTarget = null;
    if (view?.location) view.history?.replaceState(null, "", view.location.pathname + view.location.search);
  };
  /** The shared Characters panel, created on first open so a page that never opens it adds no dialog, listener or poll. */
  let characters: ReturnType<typeof createCampaignCharacters> | null = null;
  function openCharacters(target: "starting" | string | null, opener: HTMLElement | null, fleshOut = false): void {
    if (disposed || !projection.campaign) return;
    characters ??= createCampaignCharacters({
      api: composition.api,
      cast: castApi,
      campaignId: () => projection.campaign?.id ?? null,
      turnControlStyle: () => composerCampaign()?.turnControlStyle,
      generationActive: () => projection.generation !== null,
      navigateToTurn: async (turnNumber) => { await openTurn(turnNumber); },
      pointOfView: () => pointOfView.current(),
      onShown: consumePendingCharacters,
      onClosed: () => { void pointOfView.refresh(); }
    });
    void characters.open(target, opener, { fleshOut });
  }

  // --- Answers to the page's own buttons ---

  const turnOf = (button: HTMLElement): number => Number(button.dataset.turnNumber);
  const actions: Readonly<Record<string, (button: HTMLElement) => void>> = {
    "previous-turn": (button) => goTo(currentTurnNumber() - 1, button),
    "next-turn": (button) => goTo(currentTurnNumber() + 1, button),
    "jump-to-latest": (button) => goTo(lastTurnNumber(), button),
    "open-complete-history": (button) => openHistory(button),
    "toggle-reading-panel": (button) => readingPanel.toggle(button),
    "resume-reading": () => { void resumeReading(); },
    "load-older-scenes": (button) => loadScenes("older", button),
    "load-newer-scenes": (button) => loadScenes("newer", button),
    "retry-scene-group": () => { void continuous.retry(); },
    "edit-response": (button) => { if (projection.generation === null) editResponse(button); },
    "inspect-state": (button) => inspectState(turnOf(button), button),
    "undo-latest": () => { void tools.undoLatest().then((done) => { if (done && !disposed) focusScene(latestTurnNumber()); }, () => undefined); },
    "previous-picture": (button) => illustrations.showVariant(button.dataset.segmentId ?? "", -1),
    "next-picture": (button) => illustrations.showVariant(button.dataset.segmentId ?? "", 1),
    "begin-story": beginStory,
    "cancel-generation": () => { void generation.cancel(); },
    "resume-generation": () => { ui.setGenerationFollowing(true); if (projection.campaign) void generation.resume(projection.campaign.id); },
    "resume-generation-following": () => { ui.setGenerationFollowing(true); follow(); },
    "retry-generation": () => { ui.setGenerationFollowing(true); void generation.retry(); },
    "discard-generation": () => {
      void generation.discard().then((discarded) => {
        if (!discarded || disposed) return;
        restoreFailedPrompt();
        void pointOfView.refresh();
      });
    },
    "keep-generation-review": () => sendDecision("keep"),
    "retry-generation-review": () => sendDecision("retry"),
    "repair-format-generation-review": () => sendDecision("repair_format"),
    "retry-story": () => { void load().then(openPendingCharacters); }
  };
  const onClick = (event: Event): void => {
    const target = event.target as Element | null;
    const button = typeof target?.closest === "function" ? target.closest<HTMLElement & { disabled?: boolean }>("[data-action]") : null;
    if (button && !button.disabled) actions[button.dataset.action!]?.(button);
  };
  readerRoot.addEventListener("click", onClick);

  // --- Following the story, the profile and this device ---

  const unsubscribeStore = composition.campaignStore.store.subscribe((next) => {
    const before = projection;
    const [previous, latest] = [latestOf(before), latestOf(next)];
    const continues = before.campaign !== null && before.campaign.id === next.campaign?.id;
    const writes = ({ generation: written }: CampaignProjection) => written !== null && isWriting(written);
    // Also when it goes on after a decision. The panel for that has gone, so the page moves without the reader.
    const began = opened && continues && !writes(before) && writes(next);
    const finished = opened && continues && before.generation !== null && next.generation === null && latest !== null
      && (previous?.id !== latest.id || previous.narration !== latest.narration);
    // The page opens at the latest turn. That can still become another one while the page loads.
    const moved = !opened && continues && latest !== null && previous?.id !== latest.id && viewsLatest();
    // A new turn takes the page over from the latest one, and gives it back when nothing comes of it.
    const turned = continues && newTurnNumber(before) === null && newTurnNumber(next) !== null && viewsLatest() && (opened || route.turnNumber === null);
    const returned = continues && viewsNewTurn() && newTurnNumber(next) === null;
    const inReader = holdsFocus(readerRoot);
    const apply = (selected: number | null): void => {
      projection = next;
      history.sync(next);
      if (ui.get().continuousReading) continuous.sync(next, selected ?? ui.get().viewTurnNumber);
      if (selected !== null) ui.setViewTurnNumber(selected);
      syncComposer();
      if (isUnrecoverableAppendFailure(next.generation)) restoreFailedPrompt();
      drafts.sync();
      render();
    };
    if (finished) {
      // Before the page draws it, so its pictures do not go away and come back.
      illustrations.accept(latest);
      showFinishedTurn(latest.turnNumber, previous?.turnNumber === latest.turnNumber, apply);
    } else {
      apply(turned ? newTurnNumber(next) : moved || returned ? latest?.turnNumber ?? null : null);
      if (turned && opened) viewport.reveal(reader.scene(lastTurnNumber()) ?? reader.recovery);
      if (began) follow();
      // The input makes room for the new turn, and comes back when that turn is given up.
      if (inReader && lostFocus()) {
        if (began) reader.preview.focus({ preventScroll: true });
        else if (next.generation === null && composerShown()) composer.focusDraft();
      }
      // The saved version is back, either alone or with what went wrong below it.
      if (opened && returned && next.generation === null) viewport.showEnd(composer.element);
      else if (opened && continues && (returned || (isRewriting(before.generation) && !isRewriting(next.generation))) && viewsLatest()) {
        const back = next.generation === null ? reader.scene(latestTurnNumber()) : reader.recovery;
        if (back) viewport.reveal(back);
      }
    }
    currentStateDialog?.update();
    restartDialog?.update();
    historyDialog?.update();
  });
  const unsubscribeUi = ui.subscribe(() => { render(); historyDialog?.update(); });
  const unsubscribeIllustrations = illustrations.subscribe(() => keepingPlace(render));
  const unsubscribeDisplay = display.subscribe(() => keepingPlace(render));
  const unsubscribeReading = reading.subscribe(() => keepingPlace(() => { applyReadingSettings(readerRoot, reading.get()); }));

  const applyProfile = ({ settings }: Pick<UserProfile, "settings">): void => {
    autoSubmitTurnChoices = settings?.autoSubmitTurnChoices === true;
    const reads = settings?.continuousReading === true;
    if (reads === ui.get().continuousReading) return;
    const turn = currentTurn() ?? latestOf(projection);
    // Whoever reads the turn that is being written goes with it to its own page.
    const goesAlong = !reads && viewsWritten() && (ui.get().generationFollowing || viewport.isReading(reader.preview));
    if (reads && turn && opened) continuous.start(projection, turn);
    else {
      // Scenes that were loaded in groups are only there. The one being read stays on the page.
      if (turn) history.keep(turn);
      continuous.stop();
    }
    ui.setContinuousReading(reads);
    if (goesAlong && newTurnNumber() !== null) ui.setViewTurnNumber(newTurnNumber());
  };
  const unsubscribeProfile = shell.onProfile((user) => { if (opened) keepingPlace(() => { applyProfile(user); render(); }); });

  const saveNow = (): void => { void drafts.flush(); positions.flush(); };
  const onVisibility = (): void => { if (document.visibilityState === "hidden") saveNow(); };
  // The browser's question gives the last words the time to be saved.
  const onLeave = (event: Event): void => {
    saveNow();
    if (["saving", "failed"].includes(drafts.status()) && ui.get().draft.trim()) event.preventDefault();
  };
  view?.addEventListener("pagehide", saveNow);
  view?.addEventListener("beforeunload", onLeave);
  document.addEventListener("visibilitychange", onVisibility);
  const scrollRestoration = view?.history?.scrollRestoration;
  if (view?.history && scrollRestoration) view.history.scrollRestoration = "manual";

  // --- Loading ---

  async function load(): Promise<void> {
    request?.abort();
    const controller = request = new AbortController();
    const { signal } = controller;
    const stale = (): boolean => disposed || signal.aborted;
    const first = !opened;
    ui.setPhase("loading");
    ui.setMessage(null);
    try {
      const listing = composition.api.campaigns.list(signal);
      const acceptReading = reading.request();
      if (route.campaignId === null) {
        const listed = await listing;
        if (stale()) return;
        campaigns = listed.campaigns;
        ui.setPhase("chooser");
        return;
      }
      const [listed, sync, session] = await Promise.all([
        listing, composition.api.generation.syncStatus(route.campaignId, signal), composition.api.session?.get?.(signal) ?? Promise.resolve(null)
      ]);
      if (stale()) return;
      campaigns = listed.campaigns;
      selectedCampaign = campaigns.find((campaign) => campaign.id === route.campaignId) ?? null;
      if (sync.campaign.activeTurnNumber === 0) {
        const { providers } = await composition.api.providers.list(signal).catch(() => ({ providers: [] }));
        if (stale()) return;
        canBeginStory = canResolveStoryTextProvider(selectedCampaign, providers);
      }
      const user = session?.user ?? null;
      resumeStorage.activate(user);
      const scope = user ? { userId: user.id, campaignId: sync.campaign.id } : null;
      const position = first ? await positions.open(scope) : null;
      if (stale()) return;

      const wasOnWritten = viewsWritten();
      composition.campaignStore.load(sync);
      failedPrompts.readFrom(sync);
      if (sync.generationRecovery?.status === "failed") restoreFailedPrompt();
      syncComposer();
      if (user) {
        acceptReading(user.settings?.readerPreferences);
        applyProfile(user);
      }
      void pointOfView.open(failedPrompts.pointOfView(sync));

      const latest = sync.campaign.activeTurnNumber;
      let place: ReaderPosition | null = null;
      if (first && route.turnNumber !== null) {
        if (!await history.open(route.turnNumber)) {
          if (stale()) return;
          ui.setMessage(`Persisted Turn ${route.turnNumber} was not found in this campaign.`);
          ui.setPhase("not_found");
          return;
        }
      } else if (first) {
        ui.setViewTurnNumber(lastTurnNumber());
        if (position && projection.generation === null) place = await openPosition(position) ? position : null;
        else if (position && position.turnNumber < latest) {
          resumePosition = position;
          tell(`You left off at Turn ${position.turnNumber}.`, { action: "resume-reading", label: "Resume reading" });
        }
      } else if (wasOnWritten || (ui.get().viewTurnNumber ?? 0) > lastTurnNumber()) ui.setViewTurnNumber(lastTurnNumber());
      if (stale()) return;

      // The server knows whether a turn that was sent from here is still being written. Nothing new is sent until it answers.
      sending = true;
      const reconnected = Promise.resolve(typeof composition.workflow.resume === "function" ? generation.resume(route.campaignId) : false).finally(() => { sending = false; });
      const pictures = illustrations.load(sync.campaign.id);
      await Promise.all([
        projection.generation === null ? null : reconnected,
        first ? Promise.race([pictures, new Promise((resolve) => { setTimeout(resolve, PICTURES_WAIT_MS); })]) : null
      ]);
      if (stale()) return;

      const turn = currentTurn();
      if (ui.get().continuousReading && turn && (first || !continuous.turns().length)) continuous.start(projection, turn);
      opened = true;
      ui.setPhase("loaded");
      if (first) {
        await reader.settled();
        if (stale()) return;
      }
      if (place) restorePlace(place);
      else if (first) {
        const scene = turn && reader.scene(turn.turnNumber);
        if (scene && reader.scenes()[0] !== scene) viewport.showStart(scene);
        follow();
      }
      if (selectedCampaign?.status === "active" && selectedCampaign.id === sync.campaign.id) storyResumeStore.remember(selectedCampaign.id);
      await Promise.all([drafts.open(scope), reconnected]);
      render();
    } catch (error) {
      if (stale()) return;
      ui.setMessage(error instanceof Error && error.message ? error.message : "The Story Player could not load this campaign.");
      ui.setPhase(isMissing(error) ? "not_found" : "error");
    }
  }

  render();
  void load().then(openPendingCharacters);

  return {
    dispose() {
      if (disposed) return;
      saveNow();
      disposed = true;
      request?.abort();
      characters?.dispose();
      generation.dispose();
      drafts.dispose();
      positions.dispose();
      continuous.stop();
      viewport.dispose();
      view?.removeEventListener("pagehide", saveNow);
      view?.removeEventListener("beforeunload", onLeave);
      document.removeEventListener("visibilitychange", onVisibility);
      if (view?.history && scrollRestoration) view.history.scrollRestoration = scrollRestoration;
      readerRoot.removeEventListener("click", onClick);
      unsubscribeStore();
      unsubscribeUi();
      unsubscribeIllustrations();
      unsubscribeDisplay();
      unsubscribeReading();
      unsubscribeProfile();
      readingPanel.dispose();
      history.dispose();
      illustrations.dispose();
      historyDialog?.dispose();
      stateDialog?.dispose();
      currentStateDialog?.dispose();
      composer.dispose();
      reader.dispose();
      tools.dispose();
      ui.dispose();
      shell.dispose();
    }
  };
}
