import { createButton, createField, type ButtonKind } from "./controls.js";
import { mountDialog } from "./dialog.js";
import "./confirm-dialog.css";

export interface Confirmation {
  readonly title: string;
  readonly message: string;
  /** What else happens, one line each. */
  readonly details?: readonly string[];
  readonly confirm: string;
  readonly kind?: ButtonKind;
  /** The player has to type this first. For what cannot be undone. */
  readonly typed?: string;
}

/** Asks before something is done. False when the player closes the dialog or chooses Cancel. */
export function confirmAction(document: Document, confirmation: Confirmation, opener?: HTMLElement | null): Promise<boolean> {
  return new Promise((resolve) => {
    let agreed = false;
    const { typed } = confirmation;
    const dialog = mountDialog(document, { label: confirmation.title, onClose: () => { dialog.dispose(); resolve(agreed); } });
    dialog.element.classList.add("confirm-action");
    const message = document.createElement("p");
    message.textContent = confirmation.message;
    dialog.body.append(message);
    if (confirmation.details?.length) {
      const list = document.createElement("ul");
      list.append(...confirmation.details.map((text) => { const item = document.createElement("li"); item.textContent = text; return item; }));
      dialog.body.append(list);
    }
    const confirm = createButton(document, confirmation.confirm, { kind: confirmation.kind ?? "primary", disabled: typed !== undefined, onClick: () => {
      if (confirm.disabled) return;
      agreed = true;
      dialog.close();
    } });
    confirm.dataset.confirmAction = "";
    const cancel = createButton(document, "Cancel", { onClick: () => dialog.close() });
    if (typed !== undefined) {
      const field = createField(document, `Type “${typed}” to confirm`);
      field.dataset.confirmText = "";
      field.setAttribute("autocomplete", "off");
      field.addEventListener("input", () => { confirm.disabled = field.value.trim() !== typed.trim(); });
      field.addEventListener("keydown", (event) => { if ((event as KeyboardEvent).key === "Enter") { event.preventDefault(); confirm.click(); } });
      dialog.body.append(field);
      dialog.footer.append(cancel, confirm);
      document.body.append(dialog.element);
      dialog.open(opener);
      field.focus();
      return;
    }
    dialog.footer.append(cancel, confirm);
    document.body.append(dialog.element);
    dialog.open(opener);
    // Enter must not do what cannot be taken back.
    (confirmation.kind === "danger" ? cancel : confirm).focus();
  });
}

/** Asks before changes that were not saved are given up. */
export function confirmDiscard(document: Document, title: string, message = "They have not been saved.", opener?: HTMLElement | null): Promise<boolean> {
  return confirmAction(document, { title, message, confirm: "Discard changes", kind: "danger" }, opener);
}
