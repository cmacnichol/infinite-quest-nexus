import type { AcceptedTurnCorrectionView } from "@infinite-quest/contracts";
import { confirmDiscard } from "../../ui/confirm-dialog.js";
import { createField } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { openToolDialog } from "./tool-dialog.js";

/** Corrects the text of the latest turn. What the player wrote and what the story remembers stay as they are. */
export function openCorrectionDialog(slot: HTMLElement, opener: HTMLElement | null, options: Readonly<{
  turnNumber: number;
  load: () => Promise<AcceptedTurnCorrectionView | null>;
  save: (correction: AcceptedTurnCorrectionView, narration: string) => Promise<unknown>;
}>) {
  let closed = false;
  let dirty = () => false;
  const dialog = openToolDialog(slot, opener, {
    label: "Edit Response", className: "story-dialog-wide",
    mayClose: () => !dirty() || confirmDiscard(slot.ownerDocument, "Discard your changes to this response?"),
    onClose: () => { closed = true; }
  });
  const { document } = dialog;
  dialog.say("Loading the current response…");

  void options.load().catch(() => null).then((correction) => {
    if (closed) return;
    if (!correction) { dialog.say("The response could not be loaded. Close this and try again."); return; }
    dialog.say("");
    const narration = createField(document, `Text of Turn ${options.turnNumber}`, { rows: 12, value: correction.effectiveNarration });
    narration.dataset.correctionNarration = "";
    const save = actionButton(document, "save-narration-correction", "Save correction", "primary");
    dirty = () => narration.value !== correction.effectiveNarration;
    dialog.body.append(make(document, "p", "", "This changes only the text. Use Edit Campaign State to change what the story remembers."), narration);
    dialog.footer.append(save);
    narration.focus();
    save.addEventListener("click", () => {
      if (save.disabled) return;
      if (!narration.value.trim()) { dialog.say("The text of a turn cannot be empty."); return; }
      save.disabled = narration.disabled = true;
      dialog.say("Saving…");
      void options.save(correction, narration.value).then((saved) => {
        if (closed) return;
        if (saved) { dirty = () => false; dialog.close(); } else dialog.say("");
      }, () => dialog.say("The correction could not be saved. Your changes are still here.")).finally(() => { save.disabled = narration.disabled = false; });
    });
  });
  return dialog;
}
