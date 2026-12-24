import { createButton, type ButtonControl } from "../../ui/controls.js";
import { make, setText } from "../dom.js";
import "./choices.css";

export interface ChoicesState {
  readonly choices: readonly string[];
  readonly selected: readonly number[];
  readonly disabled: boolean;
  /** The player set that choosing a suggestion sends it at once. */
  readonly sendsAtOnce: boolean;
}

export interface ChoicesControl {
  readonly element: HTMLElement;
  update(state: ChoicesState): void;
  dispose(): void;
}

let nextId = 0;

export function mountChoices(document: Document, onChoose: (index: number) => void): ChoicesControl {
  const element = make(document, "section", "story-choice-controls");
  const hint = make(document, "p", "story-choices__hint");
  hint.id = `story-choices-hint-${++nextId}`;
  const list = make(document, "div", "story-choices__inline");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Suggestions");
  list.setAttribute("aria-describedby", hint.id);
  element.append(hint, list);
  element.hidden = true;

  let state: ChoicesState = { choices: [], selected: [], disabled: false, sendsAtOnce: false };
  let drawn = "[]";
  let buttons: ButtonControl[] = [];
  let disposed = false;

  return {
    element,
    update(next) {
      if (disposed) return;
      state = next;
      const signature = JSON.stringify(next.choices);
      if (signature !== drawn) {
        drawn = signature;
        buttons = next.choices.map((choice, index) => {
          const button = createButton(document, choice);
          button.dataset.inlineChoice = "";
          button.dataset.choiceIndex = String(index);
          button.addEventListener("click", () => { if (!disposed && !state.disabled) onChoose(index); });
          return button;
        });
        list.replaceChildren(...buttons);
      }
      element.hidden = !buttons.length;
      setText(hint, next.sendsAtOnce ? "Choose a suggestion to continue with it, or write your own below." : "Choose suggestions to add them to your text, or write your own.");
      buttons.forEach((button, index) => {
        button.setAttribute("aria-pressed", String(next.selected.includes(index)));
        button.disabled = next.disabled;
      });
    },
    dispose() { disposed = true; element.remove(); }
  };
}
