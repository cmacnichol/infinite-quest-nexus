import { buildCurrentStateUpdate, createCampaignContinuityDraft, NexusApiError } from "@infinite-quest/client-core";
import type { CampaignRuntimeStateResponse, CampaignRuntimeStateUpdate } from "@infinite-quest/contracts";
import { createCampaignContinuityEditor, type CampaignContinuityEditor } from "../../campaign-continuity-editor.js";
import { actionButton, make, setText } from "../dom.js";
import { openToolDialog } from "./tool-dialog.js";

export interface CurrentStateDialogOptions {
  readonly load: () => Promise<CampaignRuntimeStateResponse | null>;
  readonly save: (request: CampaignRuntimeStateUpdate) => Promise<CampaignRuntimeStateResponse | null>;
  /** Reads the campaign again as well, because another tab may have changed it. */
  readonly reload: () => Promise<CampaignRuntimeStateResponse | null>;
  readonly generating: () => boolean;
  readonly confirm: (question: string) => boolean;
  readonly onClose: () => void;
}

/** Corrects what the story remembers now. Earlier turns keep the state they had. */
export function openCurrentStateDialog(slot: HTMLElement, opener: HTMLElement | null, options: CurrentStateDialogOptions) {
  let state: CampaignRuntimeStateResponse | null = null;
  let editor: CampaignContinuityEditor | null = null;
  let dirty = false, busy = false, stale = false, closed = false;
  let error = "";
  const dialog = openToolDialog(slot, opener, {
    label: "Edit Campaign State",
    className: "story-dialog-wide",
    mayClose: () => !dirty || options.confirm("Discard unsaved current state changes?"),
    onClose: () => { closed = true; editor?.dispose(); options.onClose(); }
  });
  const { document } = dialog;
  const about = make(document, "p");
  const place = make(document, "div");
  dialog.body.append(about, place);
  const reload = actionButton(document, "reload-current-state", "Reload current state", "quiet");
  const save = actionButton(document, "save-current-state", "Save Campaign State", "primary");
  dialog.footer.append(reload, save);

  const update = () => {
    if (closed) return;
    const generating = options.generating();
    reload.disabled = !state || busy || generating;
    save.disabled = reload.disabled || stale;
    editor?.setDisabled(save.disabled);
    setText(about, state ? `Current state after turn ${state.activeTurnNumber} · revision ${state.revision}. Changes apply to future turns only.` : "");
    dialog.say([
      ...(generating ? ["Story generation is active or needs attention. Campaign state changes are temporarily unavailable; your draft is preserved."] : []),
      ...(stale ? ["Current state changed while you were editing. Reload before saving; your draft is still available."] : []),
      ...(error ? [error] : []),
      ...(!state && !error ? ["Loading campaign state…"] : [])
    ].join(" "));
  };
  const show = (next: CampaignRuntimeStateResponse) => {
    state = next;
    editor?.dispose();
    editor = createCampaignContinuityEditor(document, createCampaignContinuityDraft(next), {
      idPrefix: "story-current-state", onChange: () => { dirty = true; }
    });
    dirty = stale = false;
    place.replaceChildren(editor.element);
  };
  const run = async (work: () => Promise<void>, failure: string) => {
    busy = true;
    error = "";
    update();
    try { await work(); } catch (caught) {
      stale ||= caught instanceof NexusApiError && caught.statusCode === 409;
      error = failure;
    }
    busy = false;
    update();
  };

  save.addEventListener("click", () => {
    if (save.disabled || !state || !editor) return;
    const base = state, edited = editor;
    void run(async () => {
      const saved = await options.save(buildCurrentStateUpdate(base, edited.readDraft()));
      if (!saved || closed) return;
      dirty = false;
      dialog.close();
    }, "Current state could not be saved. Your edits are preserved.");
  });
  reload.addEventListener("click", () => {
    if (reload.disabled || (dirty && !options.confirm("Discard unsaved current state changes and reload?"))) return;
    void run(async () => { const next = await options.reload(); if (next && !closed) show(next); }, "Current state could not be reloaded. Your edits are preserved.");
  });
  void run(async () => {
    const next = await options.load();
    if (closed) return;
    if (!next) throw new Error("No state");
    show(next);
  }, "The campaign state could not be loaded. Close this and try again.");

  return { update, close: dialog.close, dispose: dialog.dispose };
}
