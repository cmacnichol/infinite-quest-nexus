import { onTestFinished } from "vitest";

/** Linkedom has no modal dialogs. This gives its elements the methods, for one test, and sends the events that a browser sends. */
export function installDialogs(document: Document): void {
  const prototype = Object.getPrototypeOf(document.createElement("dialog")) as object;
  const { Event } = document.defaultView as unknown as { Event: typeof globalThis.Event };
  const saved = (["showModal", "close", "open"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(prototype, name)] as const);
  onTestFinished(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor);
      else delete (prototype as Record<string, unknown>)[name];
    }
  });
  const method = (value: (this: HTMLElement) => void) => ({ configurable: true, writable: true, value });
  Object.defineProperties(prototype, {
    showModal: method(function () { this.setAttribute("open", ""); }),
    close: method(function () {
      if (!this.hasAttribute("open")) return;
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    }),
    open: {
      configurable: true,
      get(this: HTMLElement) { return this.hasAttribute("open"); },
      set(this: HTMLElement, value: boolean) { if (value) this.setAttribute("open", ""); else this.removeAttribute("open"); }
    }
  });
}

/** What Escape does: the dialog may refuse, and closes otherwise. */
export function pressEscape(dialog: HTMLDialogElement): void {
  const { Event } = dialog.ownerDocument.defaultView as unknown as { Event: typeof globalThis.Event };
  if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
}

/** The confirmation that is open, and the two answers to it. */
export function openQuestion(document: Document) {
  const dialog = document.querySelector<HTMLDialogElement>("dialog.confirm-action[open]");
  if (!dialog) return null;
  const confirm = dialog.querySelector<HTMLElement>("[data-confirm-action]")!;
  return {
    title: document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent ?? "",
    text: dialog.textContent ?? "",
    confirm: () => confirm.click(),
    cancel: () => pressEscape(dialog)
  };
}
