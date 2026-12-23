import { mountDialog, type DialogHandle, type DialogOptions } from "../../ui/dialog.js";
import { setText, statusLine } from "../dom.js";
import "./dialogs.css";

export interface ToolDialog extends DialogHandle {
  readonly document: Document;
  isOpen(): boolean;
  /** One line above the buttons. Empty hides it. */
  say(text: string): void;
}

const isOpen = (element: HTMLDialogElement): boolean => element.open || element.hasAttribute("open");

/** A dialog of the Story page. All of them live in `slot`, outside the reader, so the reader's colors do not reach them. */
export function mountToolDialog(slot: HTMLElement, options: DialogOptions & Readonly<{ className?: string }>): ToolDialog {
  const document = slot.ownerDocument;
  const dialog = mountDialog(document, options);
  dialog.element.classList.add("story-dialog", ...(options.className ? [options.className] : []));
  dialog.element.dataset.storyToolDialog = "";
  const status = statusLine(document, "story-dialog-status");
  status.dataset.storyStatus = "";
  dialog.element.insertBefore(status, dialog.footer);
  slot.append(dialog.element);
  return { ...dialog, document, isOpen: () => isOpen(dialog.element), say: (text) => setText(status, text) };
}

/** A dialog that is made for one use: it opens at once and is gone after it closes. */
export function openToolDialog(slot: HTMLElement, opener: HTMLElement | null, options: Parameters<typeof mountToolDialog>[1]): ToolDialog {
  const dialog: ToolDialog = mountToolDialog(slot, { ...options, onClose: () => { options.onClose?.(); dialog.dispose(); } });
  dialog.open(opener);
  return dialog;
}

/** Says something in the dialog the player is looking at. False when none is open. */
export function sayInOpenDialog(slot: HTMLElement, text: string): boolean {
  const open = [...slot.querySelectorAll<HTMLDialogElement>("[data-story-tool-dialog]")].filter(isOpen).at(-1);
  const status = open?.querySelector<HTMLElement>("[data-story-status]");
  if (status) setText(status, text);
  return Boolean(status);
}
