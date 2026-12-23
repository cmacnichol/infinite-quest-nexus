import { createButton, type ButtonControl, type ButtonKind } from "../ui/controls.js";

export function make<K extends keyof HTMLElementTagNameMap>(document: Document, tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** Leaves an unchanged text alone, so a screen reader does not say it again and a selection stays. */
export function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

/** A button that the Story page answers by its `data-action`. */
export function actionButton(document: Document, action: string, label: string, kind: ButtonKind = "secondary"): ButtonControl {
  const button = createButton(document, label, { kind });
  button.dataset.action = action;
  return button;
}

export function statusLine(document: Document, className: string): HTMLElement {
  const line = make(document, "p", className);
  line.setAttribute("role", "status");
  line.setAttribute("aria-live", "polite");
  return line;
}
