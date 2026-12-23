import { mountStateEditor, type StateEditorOptions } from "../../campaigns/state-editor.js";
import { confirmDiscard } from "../../ui/confirm-dialog.js";
import { openToolDialog } from "./tool-dialog.js";

export type CurrentStateDialogOptions = Pick<StateEditorOptions, "load" | "save" | "reload" | "generating" | "turnControlStyle"> & Readonly<{ onClose: () => void }>;

/** Corrects what the story remembers now, without leaving the story. */
export function openCurrentStateDialog(slot: HTMLElement, opener: HTMLElement | null, options: CurrentStateDialogOptions) {
  const dialog = openToolDialog(slot, opener, {
    label: "Edit Campaign State",
    className: "story-dialog-wide",
    mayClose: () => !editor.changed() || confirmDiscard(slot.ownerDocument, "Discard your changes to the campaign's state?"),
    onClose: () => { editor.dispose(); options.onClose(); }
  });
  const editor = mountStateEditor(dialog.document, { ...options, idPrefix: "story-current-state", say: dialog.say, onSaved: () => dialog.close() });
  dialog.body.append(editor.element);
  dialog.footer.append(editor.reload, editor.save);
  return { update: editor.update, close: dialog.close, dispose: dialog.dispose };
}
