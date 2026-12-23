import type { AcceptedTurnCorrectionView } from "@infinite-quest/contracts";
import { confirmDiscard } from "../../ui/confirm-dialog.js";
import { createField, focusWhenReady } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { openToolDialog } from "./tool-dialog.js";

const AGAIN = "Copy your text, reload the page and try again.";
/** The server answers with one of these words. The two clients of the pages keep it in different places. */
const REFUSALS = new Map([
  ["active_turn_changed", `The story went on in the meantime. ${AGAIN}`],
  ["correction_revision_changed", `This response was corrected somewhere else in the meantime. ${AGAIN}`],
  ["generation_active", "A turn is being written, or waits for a decision. Save this again afterwards."],
  ["mechanics_leak", "The text speaks of rolls, stats or other rules of the game. Take that out and save again."],
  ["invalid_request", "The server did not take this text. It may be the same as before."]
]);
const refusal = (error: unknown): string | undefined => {
  const { errorName, message } = (error ?? {}) as { errorName?: string; message?: string };
  return REFUSALS.get(errorName ?? "") ?? REFUSALS.get(message ?? "");
};

/** Corrects the text of an accepted turn. What the player wrote and what the story remembers stay as they are. */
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
    const narration = createField(document, `Text of Turn ${options.turnNumber}`, { rows: 12, value: correction.effectiveNarration, maxLength: 200_000 });
    narration.dataset.correctionNarration = "";
    const save = actionButton(document, "save-narration-correction", "Save correction", "primary");
    dirty = () => narration.value !== correction.effectiveNarration;
    dialog.body.append(make(document, "p", "", "This changes only the text. What the story remembers is changed on the State page of the campaign."), narration);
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
      }, (error: unknown) => dialog.say(refusal(error) ?? "The correction could not be saved. Your changes are still here."))
        .finally(() => { save.disabled = narration.disabled = false; if (!closed) void focusWhenReady(save); });
    });
  });
  return dialog;
}
