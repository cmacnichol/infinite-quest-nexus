import { GAME_DATA_KEPT_NOTE, buildCurrentStateUpdate, campaignHidesGameData, createCampaignContinuityDraft, hasCampaignContinuityChanges } from "@infinite-quest/client-core";
import type { CampaignRuntimeStateResponse, CampaignRuntimeStateUpdate } from "@infinite-quest/contracts";
import { createCampaignContinuityEditor, type CampaignContinuityEditor } from "../campaign-continuity-editor.js";
import { actionButton, make, setText } from "../story/dom.js";
import { problemText } from "../ui/blocks.js";
import { confirmDiscard } from "../ui/confirm-dialog.js";
import type { ButtonControl } from "../ui/controls.js";
import { gameDataLines } from "./state-lines.js";
import { createTrackerEditor, type TrackerEditor } from "./tracker-editor.js";
import "./state-editor.css";

export interface StateEditorOptions {
  readonly idPrefix: string;
  load(): Promise<CampaignRuntimeStateResponse | null>;
  /** Null when the page was left in the meantime. */
  save(request: CampaignRuntimeStateUpdate): Promise<CampaignRuntimeStateResponse | null>;
  /** Reads the campaign again as well, because another tab may have changed it. */
  reload(): Promise<CampaignRuntimeStateResponse | null>;
  generating(): boolean;
  turnControlStyle(): unknown;
  /** One line about what is going on. Empty hides it. */
  say(text: string): void;
  onChange?(changed: boolean): void;
  onSaved?(): void;
}

export interface StateEditor {
  readonly element: HTMLElement;
  readonly reload: ButtonControl;
  readonly save: ButtonControl;
  changed(): boolean;
  /** Call it when a turn began or ended. */
  update(): void;
  dispose(): void;
}

/** The number with which the server refused a request. */
const refusal = (error: unknown): unknown => {
  const { status, statusCode } = (error ?? {}) as { status?: unknown; statusCode?: unknown };
  return status ?? statusCode;
};

/** Corrects what the story remembers now. Earlier turns keep the state they had. The Story page and the campaign page use the same one. */
export function mountStateEditor(document: Document, options: StateEditorOptions): StateEditor {
  let state: CampaignRuntimeStateResponse | null = null;
  let continuity: CampaignContinuityEditor | null = null, trackers: TrackerEditor | null = null, trackersBefore = "[]";
  let busy = false, stale = false, disposed = false, error = "";
  const element = make(document, "div", "state-editor"), about = make(document, "p"), place = make(document, "div", "state-editor-fields");
  element.append(about, place);
  const reload = actionButton(document, "reload-current-state", "Reload current state", "quiet");
  const save = actionButton(document, "save-current-state", "Save current state", "primary");

  const changed = () => Boolean(state && continuity && (hasCampaignContinuityChanges(state, continuity.readDraft()) || (trackers && JSON.stringify(trackers.read()) !== trackersBefore)));
  const update = () => {
    if (disposed) return;
    const generating = options.generating();
    reload.disabled = busy || generating;
    save.disabled = !state || reload.disabled || stale;
    continuity?.setDisabled(save.disabled);
    trackers?.setDisabled(save.disabled);
    setText(about, state ? `Current state after turn ${state.activeTurnNumber} · revision ${state.revision}. Changes apply to future turns only.` : "");
    options.say([
      ...(generating ? ["Story generation is active or needs attention. Campaign state changes are temporarily unavailable; your draft is preserved."] : []),
      ...(stale ? ["Current state changed while you were editing. Reload before saving; your draft is still available."] : []),
      ...(error ? [error] : []),
      ...(!state && !error ? ["Loading campaign state…"] : [])
    ].join(" "));
  };
  const edited = () => options.onChange?.(changed());
  const show = (next: CampaignRuntimeStateResponse) => {
    state = next;
    stale = false;
    continuity?.dispose();
    continuity = createCampaignContinuityEditor(document, createCampaignContinuityDraft(next), { idPrefix: options.idPrefix, onChange: edited });
    if (campaignHidesGameData(options.turnControlStyle())) {
      // Without an editor for them, the trackers are sent back as they were loaded.
      trackers = null;
      const note = make(document, "p", "", GAME_DATA_KEPT_NOTE);
      note.dataset.gameDataNote = "";
      place.replaceChildren(continuity.element, note);
    } else {
      trackers = createTrackerEditor(document, next.trackers, edited);
      trackersBefore = JSON.stringify(trackers.read());
      const more = make(document, "details", "state-editor-game-data");
      more.append(make(document, "summary", "", "Stats and event triggers"), ...gameDataLines(document, next));
      place.replaceChildren(continuity.element, trackers.element, more);
    }
    edited();
  };
  const run = async (work: () => Promise<void>, failure: string) => {
    busy = true;
    error = "";
    update();
    try { await work(); } catch (caught) {
      stale ||= refusal(caught) === 409;
      error = refusal(caught) === 400 ? `${failure} ${problemText(caught)}` : failure;
    }
    busy = false;
    update();
  };

  save.addEventListener("click", () => {
    if (save.disabled || !state || !continuity || trackers?.check() === false) return;
    const request = buildRequest(state, continuity, trackers);
    if (!request) return;
    void run(async () => {
      const saved = await options.save(request);
      if (!saved || disposed) return;
      show(saved);
      options.onSaved?.();
    }, "Current state could not be saved. Your edits are preserved.");
  });
  function buildRequest(base: CampaignRuntimeStateResponse, editor: CampaignContinuityEditor, trackerEditor: TrackerEditor | null): CampaignRuntimeStateUpdate | null {
    try {
      return buildCurrentStateUpdate(base, editor.readDraft(), { turnControlStyle: options.turnControlStyle(), ...(trackerEditor ? { trackers: trackerEditor.read() } : {}) });
    } catch {
      error = "One of the texts is too long, or there are too many entries. Shorten them and save again.";
      update();
      return null;
    }
  }
  reload.addEventListener("click", async () => {
    if (reload.disabled || (changed() && !await confirmDiscard(document, "Discard your changes and reload?", "The changes to the current state have not been saved.", reload)) || disposed || reload.disabled) return;
    void run(async () => { const next = await options.reload(); if (next && !disposed) show(next); }, "Current state could not be reloaded. Your edits are preserved.");
  });
  void run(async () => {
    const next = await options.load();
    if (disposed) return;
    if (!next) throw new Error("No state");
    show(next);
  }, "The campaign state could not be loaded. Try to reload it.");

  return { element, reload, save, changed, update, dispose() { disposed = true; continuity?.dispose(); } };
}
