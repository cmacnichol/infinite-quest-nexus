import type { IllustrationSegment } from "@infinite-quest/contracts";
import type { PictureDescription } from "../../story-player-illustrations.js";
import { createField } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { openToolDialog } from "./tool-dialog.js";

/** The words that the shown picture was made from. */
export function pictureDescription(segment: IllustrationSegment, shown = 0): PictureDescription {
  const picture = segment.variants[shown];
  return picture?.prompt
    ? { text: picture.prompt, describesPeople: picture.describesPeople === true, ...(picture.describedPeople ? { describedPeople: picture.describedPeople } : {}) }
    : { text: segment.resolvedPrompt || segment.directPrompt, describesPeople: false };
}

export interface PictureDialogPorts {
  /** Writes the description again. Null when that failed. */
  describe(): Promise<PictureDescription | null>;
  submit(description: PictureDescription): Promise<boolean>;
}

/** Makes one picture of the latest turn again from another description. */
export function openPictureDialog(slot: HTMLElement, opener: HTMLElement | null, initial: PictureDescription, ports: PictureDialogPorts) {
  let closed = false;
  /** What is known about the text in the box, whose words the player can change. */
  let known = initial;
  let earlier: PictureDescription | null = null;
  const dialog = openToolDialog(slot, opener, { label: "Describe the picture", onClose: () => { closed = true; } });
  const { document } = dialog;
  const description = createField(document, "What the picture shows", { rows: 6, value: initial.text });
  description.dataset.picturePrompt = "";
  const rewrite = actionButton(document, "rewrite-description", "Write the description again");
  const restore = actionButton(document, "restore-description", "Back to the earlier text", "quiet");
  const again = actionButton(document, "regenerate-image", "Make this picture again", "primary");
  restore.hidden = true;
  const tools = make(document, "div", "story-picture-tools");
  tools.append(rewrite, restore);
  dialog.body.append(
    make(document, "p", "", "Only this picture changes. The story stays as it is."),
    description,
    make(document, "p", "story-dialog-note", "A new description uses the current picture instructions, art style and character details. You can change it before the picture is made."),
    tools
  );
  dialog.footer.append(again);

  const setBusy = (busy: boolean) => { for (const control of [description, rewrite, restore, again]) control.disabled = busy; };
  const show = (next: PictureDescription) => { description.value = next.text; known = next; };

  rewrite.addEventListener("click", () => {
    if (rewrite.disabled) return;
    setBusy(true);
    dialog.say("Writing the description…");
    void ports.describe().then((written) => {
      if (closed) return;
      setBusy(false);
      if (!written) { dialog.say("The description could not be written again. Your text is unchanged."); return; }
      earlier = { ...known, text: description.value };
      show(written);
      restore.hidden = false;
      dialog.say("This is the new description. The picture is not made yet.");
      description.focus();
    });
  });
  restore.addEventListener("click", () => {
    if (restore.disabled || !earlier) return;
    show(earlier);
    earlier = null;
    restore.hidden = true;
    dialog.say("");
    description.focus();
  });
  again.addEventListener("click", () => {
    if (again.disabled) return;
    if (!description.value.trim()) { dialog.say("Describe the picture first."); return; }
    setBusy(true);
    dialog.say("Sending…");
    void ports.submit({ ...known, text: description.value }).then((sent) => {
      if (closed) return;
      if (sent) { dialog.close(); return; }
      setBusy(false);
      dialog.say("The picture could not be made again. It is unchanged.");
    });
  });
  description.focus();
  return dialog;
}
