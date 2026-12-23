import { createButton } from "./controls.js";
import "./dialog.css";

export interface DialogHandle {
  readonly element: HTMLDialogElement;
  readonly body: HTMLElement;
  readonly footer: HTMLElement;
  open(opener?: HTMLElement | null): void;
  close(): void;
  dispose(): void;
}

export interface DialogOptions {
  readonly label: string;
  /** Asked when the player closes the dialog. False keeps it open. With a promise it stays open until the answer is there. */
  readonly mayClose?: () => boolean | Promise<boolean>;
  readonly onClose?: () => void;
}

let nextDialogTitleId = 0;

function activeElement(document: Document): HTMLElement | null {
  const candidate = document.activeElement;
  return candidate?.nodeType === 1 && typeof (candidate as HTMLElement).focus === "function"
    ? candidate as HTMLElement
    : null;
}

function isOpen(dialog: HTMLDialogElement): boolean {
  return dialog.open || dialog.hasAttribute("open");
}

export function mountDialog(document: Document, options: Readonly<DialogOptions>): DialogHandle {
  const element = document.createElement("dialog");
  element.className = "app-dialog";
  element.setAttribute("aria-modal", "true");

  const heading = document.createElement("h2");
  heading.className = "app-dialog__title";
  heading.id = `infinite-quest-dialog-title-${++nextDialogTitleId}`;
  heading.textContent = options.label;
  element.setAttribute("aria-labelledby", heading.id);

  const closeButton = createButton(document, "Close");
  closeButton.classList.add("app-dialog__close");
  closeButton.setAttribute("aria-label", `Close ${options.label}`);

  const header = document.createElement("header");
  header.className = "app-dialog__header";
  header.append(heading, closeButton);

  const body = document.createElement("div");
  body.className = "app-dialog__body";
  const footer = document.createElement("footer");
  footer.className = "app-dialog__footer";
  element.append(header, body, footer);

  let disposed = false;
  let opener: HTMLElement | null = null;

  const restoreOpener = () => {
    const previousOpener = opener;
    opener = null;
    if (previousOpener?.isConnected) previousOpener.focus();
    options.onClose?.();
  };

  const close = () => {
    if (disposed || !isOpen(element)) return;
    element.close();
  };

  const open = (nextOpener: HTMLElement | null = activeElement(document)) => {
    if (disposed || isOpen(element)) return;
    opener = nextOpener;
    element.showModal();
    closeButton.focus();
  };

  let asking = false;
  /** Whether the dialog may close now. A later yes closes it. */
  const mayCloseNow = (): boolean => {
    if (asking) return false;
    const answer = options.mayClose?.() ?? true;
    if (typeof answer === "boolean") return answer;
    asking = true;
    void answer.catch(() => false).then((yes) => { asking = false; if (yes) close(); });
    return false;
  };
  const closeByPlayer = () => { if (mayCloseNow()) close(); };
  const onCancel = (event: Event) => { if (event.target === element && !mayCloseNow()) event.preventDefault(); };

  const dispose = () => {
    if (disposed) return;
    close();
    disposed = true;
    closeButton.removeEventListener("click", closeByPlayer);
    element.removeEventListener("cancel", onCancel);
    element.removeEventListener("close", restoreOpener);
    element.remove();
  };

  closeButton.addEventListener("click", closeByPlayer);
  element.addEventListener("cancel", onCancel);
  element.addEventListener("close", restoreOpener);

  return { element, body, footer, open, close, dispose };
}
