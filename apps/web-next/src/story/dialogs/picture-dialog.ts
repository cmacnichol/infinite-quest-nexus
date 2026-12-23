import type { IllustrationSegment } from "@infinite-quest/contracts";
import { createField } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { openToolDialog } from "./tool-dialog.js";

/** The words that the shown picture was made from. */
export const pictureDescription = (segment: IllustrationSegment, shown = 0): string =>
  segment.variants[shown]?.prompt || segment.resolvedPrompt || segment.directPrompt;

/** Makes one picture of the latest turn again from another description. */
export function openPictureDialog(slot: HTMLElement, opener: HTMLElement | null, initial: string, submit: (description: string) => Promise<boolean>) {
  let closed = false;
  const dialog = openToolDialog(slot, opener, { label: "Describe the picture", onClose: () => { closed = true; } });
  const { document } = dialog;
  const description = createField(document, "What the picture shows", { rows: 6, value: initial });
  description.dataset.picturePrompt = "";
  const again = actionButton(document, "regenerate-image", "Make this picture again", "primary");
  dialog.body.append(make(document, "p", "", "Only this picture changes. The story stays as it is."), description);
  dialog.footer.append(again);
  again.addEventListener("click", () => {
    if (again.disabled) return;
    if (!description.value.trim()) { dialog.say("Describe the picture first."); return; }
    again.disabled = true;
    dialog.say("Sending…");
    void submit(description.value).then((sent) => {
      if (closed) return;
      if (sent) { dialog.close(); return; }
      again.disabled = false;
      dialog.say("The picture could not be made again. It is unchanged.");
    });
  });
  description.focus();
  return dialog;
}
