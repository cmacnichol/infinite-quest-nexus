import type { StoryLengthProfile } from "@infinite-quest/contracts";
import { confirmDiscard } from "../../ui/confirm-dialog.js";
import { createField } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { mountStartFailure, type StartFailure } from "../failure-parts.js";
import { DRAFT_LIMIT } from "../ui/draft-field.js";
import { mountTurnLength } from "../ui/turn-length.js";
import { openToolDialog } from "./tool-dialog.js";

/** Writes the latest turn again. The text in the composer is another one and stays there. */
export function openRetryDialog(slot: HTMLElement, opener: HTMLElement | null, options: Readonly<{
  turnNumber: number;
  action: string;
  /** The character that the turn follows. The new version follows the same one. */
  leader: string | null;
  campaignLength: StoryLengthProfile;
  /** Whether the new version was queued, or why it was not. */
  submit: (action: string, length: StoryLengthProfile | null) => Promise<boolean | StartFailure>;
  onClose: () => void;
}>) {
  let closed = false;
  let length: StoryLengthProfile | null = null;
  const dialog = openToolDialog(slot, opener, {
    label: `Retry Turn ${options.turnNumber}`,
    // Text that is on its way is offered again the next time.
    mayClose: () => submit.disabled || action.value === options.action || confirmDiscard(slot.ownerDocument, "Discard your changes to this turn?"),
    onClose: () => { closed = true; turnLength.dispose(); options.onClose(); }
  });
  const { document } = dialog;
  dialog.element.dataset.storyRetry = "";
  const action = createField(document, "What you wrote for this turn", { rows: 4, value: options.action, maxLength: DRAFT_LIMIT });
  action.dataset.retryAction = "";
  const failure = mountStartFailure(document);
  const turnLength = mountTurnLength(document, (profile) => { length = profile; updateLength(); });
  const updateLength = () => turnLength.update({ campaignDefault: options.campaignLength, override: length, disabled: action.disabled });
  updateLength();
  dialog.body.append(make(document, "p", "", `The turn is written again${options.leader ? ` for ${options.leader}` : ""}. The new version takes the place of the old one. If you cancel or it cannot be finished, the old one comes back.`), action, turnLength.element, failure.element);
  const submit = actionButton(document, "regenerate-turn", "Regenerate turn", "primary");
  dialog.footer.append(submit);

  const send = () => {
    if (submit.disabled) return;
    if (!action.value.trim()) { dialog.say("Write something for this turn first."); action.focus(); return; }
    submit.disabled = action.disabled = true;
    updateLength();
    failure.update(null);
    dialog.say("Sending…");
    void options.submit(action.value, length).catch(() => false).then((sent) => {
      if (closed) return;
      if (sent === true) { dialog.close(); return; }
      submit.disabled = action.disabled = false;
      updateLength();
      dialog.say(sent ? "" : "The turn could not be sent. Your text is still here.");
      if (sent) failure.update(sent);
    });
  };
  submit.addEventListener("click", send);
  action.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    send();
  });
  action.focus();
  return dialog;
}
