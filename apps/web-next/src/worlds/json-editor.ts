import { createField, hideLabel, type ButtonControl, type FieldControl } from "../ui/controls.js";

/** A part of the draft as JSON text, folded away. What was typed takes effect when it is applied. */
export function createJsonEditor(document: Document, options: Readonly<{ title: string; label: string; rows: number }>, ...buttons: ButtonControl[]): { element: HTMLDetailsElement; field: FieldControl } {
  const element = document.createElement("details"), summary = document.createElement("summary"), actions = document.createElement("div");
  element.className = "advanced-json";
  summary.textContent = options.title;
  actions.className = "advanced-json-actions";
  const field = hideLabel(createField(document, options.label, { rows: options.rows }));
  field.classList.add("code-field");
  field.setAttribute("spellcheck", "false");
  actions.append(...buttons);
  element.append(summary, field, actions);
  return { element, field };
}
