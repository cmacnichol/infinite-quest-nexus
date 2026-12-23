import { createButton, createField } from "../../ui/controls.js";
import { make, setText } from "../dom.js";

export interface DraftFieldState {
  readonly ownerKey: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly placeholder?: string;
  /** Whether the text is kept on this device. */
  readonly saved?: string;
}

export interface DraftFieldActions {
  input(text: string): void;
  clear(): void;
  /** Enter was pressed. Shift and Enter begins a new line. */
  submit(): void;
}

export interface DraftField {
  readonly element: HTMLElement;
  update(state: DraftFieldState): void;
  focus(): void;
  dispose(): void;
}

export const DRAFT_LIMIT = 12_000;
let nextFieldId = 0;

export function mountDraftField(document: Document, actions: DraftFieldActions): DraftField {
  const id = `story-draft-field-${++nextFieldId}`;
  const element = make(document, "section", "story-draft-field");
  const field = createField(document, "Custom Action", { rows: 3, maxLength: DRAFT_LIMIT });
  field.setAttribute("aria-describedby", `${id}-help ${id}-count`);
  field.setAttribute("enterkeyhint", "send");
  const clear = createButton(document, "Clear", { kind: "quiet" });
  clear.classList.add("story-clear-draft");
  clear.setAttribute("aria-label", "Clear custom action");
  const help = make(document, "p", "story-draft-help", "Enter sends. Shift and Enter begins a new line.");
  help.id = `${id}-help`;
  const count = make(document, "p", "story-draft-count");
  count.id = `${id}-count`;
  const saved = make(document, "p", "story-draft-saved");
  saved.setAttribute("role", "status");
  element.append(field, help, saved, count, clear);

  let ownerKey: string | undefined;
  let composing = false;
  const drawCount = () => {
    setText(count, `${field.value.length.toLocaleString()} / 12,000`);
    clear.disabled = !field.value || field.disabled;
  };
  const onInput = () => { drawCount(); actions.input(field.value); };
  const onCompositionStart = () => { composing = true; };
  const onCompositionEnd = () => { composing = false; };
  const onKeyDown = (event: KeyboardEvent) => {
    // While an input method is open, Enter accepts its suggestion.
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    if (!field.disabled) actions.submit();
  };
  const onClear = () => {
    field.value = "";
    drawCount();
    actions.clear();
    field.focus();
  };
  field.addEventListener("input", onInput);
  field.addEventListener("compositionstart", onCompositionStart);
  field.addEventListener("compositionend", onCompositionEnd);
  field.addEventListener("keydown", onKeyDown);
  clear.addEventListener("click", onClear);
  drawCount();

  return {
    element,
    update(state) {
      const ownerChanged = ownerKey !== state.ownerKey;
      ownerKey = state.ownerKey;
      field.disabled = state.disabled;
      if ((field.getAttribute("placeholder") ?? "") !== (state.placeholder ?? "")) {
        if (state.placeholder) field.setAttribute("placeholder", state.placeholder); else field.removeAttribute("placeholder");
      }
      if (field.value !== state.value && (ownerChanged || !composing)) field.value = state.value;
      setText(saved, state.saved ?? "");
      drawCount();
    },
    focus: () => field.focus(),
    dispose() {
      field.removeEventListener("input", onInput);
      field.removeEventListener("compositionstart", onCompositionStart);
      field.removeEventListener("compositionend", onCompositionEnd);
      field.removeEventListener("keydown", onKeyDown);
      clear.removeEventListener("click", onClear);
    }
  };
}
