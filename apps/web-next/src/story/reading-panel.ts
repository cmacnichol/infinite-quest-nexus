import { mountReadingFields, type ReadingFields } from "../preferences/reading-fields.js";
import type { ReadingSettings } from "../preferences/reading-settings.js";
import { createButton, focusWhenReady } from "../ui/controls.js";
import { make } from "./dom.js";
import "./reading-panel.css";

export interface ReadingPanel {
  isOpen(): boolean;
  toggle(opener: HTMLElement): void;
  dispose(): void;
}

/**
 * The reading settings beside the story, which shows every change at once. The panel does not block the page, so it
 * is no dialog of `ui/dialog.ts`: the story can be scrolled and played while it is open.
 */
export function mountReadingPanel(slot: HTMLElement, settings: ReadingSettings, onToggle: () => void): ReadingPanel {
  const document = slot.ownerDocument;
  let open: Readonly<{ fields: ReadingFields; opener: HTMLElement }> | null = null;

  const close = (): void => {
    if (!open) return;
    const { fields, opener } = open;
    const focused = slot.contains(document.activeElement);
    open = null;
    settings.flush();
    fields.dispose();
    slot.replaceChildren();
    onToggle();
    if (focused) opener.focus();
  };

  return {
    isOpen: () => open !== null,
    toggle(opener) {
      if (open) { close(); return; }
      const panel = make(document, "section", "reading-panel");
      const title = make(document, "h2", "", "Reading appearance");
      title.id = "reading-panel-title";
      panel.setAttribute("aria-labelledby", title.id);
      const closeButton = createButton(document, "Close", { kind: "quiet", onClick: close });
      closeButton.setAttribute("aria-label", "Close Reading appearance");
      const head = make(document, "header", "reading-panel-head");
      head.append(title, closeButton);
      const fields = mountReadingFields(document, settings);
      panel.append(head, fields.element);
      panel.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        close();
      });
      open = { fields, opener };
      slot.replaceChildren(panel);
      onToggle();
      void focusWhenReady(closeButton);
    },
    dispose() {
      open?.fields.dispose();
      open = null;
      slot.replaceChildren();
    }
  };
}
