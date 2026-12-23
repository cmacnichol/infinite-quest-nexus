import type { CampaignProjection } from "@infinite-quest/client-core";
import type { MetaResponse } from "@infinite-quest/contracts";
import type { StoryActivityRecord } from "../../story-player-tools.js";
import { focusWhenReady, type ButtonControl } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { openToolDialog, type ToolDialog } from "./tool-dialog.js";

/** The world as this campaign started with it. */
export function openWorldDialog(slot: HTMLElement, opener: HTMLElement | null, world: CampaignProjection["world"]): ToolDialog {
  const dialog = openToolDialog(slot, opener, { label: "Current World Setup" });
  const { document, body } = dialog;
  if (!world) { body.append(make(document, "p", "", "World setup is unavailable.")); return dialog; }
  body.append(make(document, "h3", "", world.title), make(document, "p", "story-dialog-note", `Version ${world.versionNumber}`),
    make(document, "p", "story-dialog-text", world.premise));
  if (world.rules) body.append(make(document, "h3", "", "Rules"), make(document, "p", "story-dialog-text", world.rules));
  const playable = world.playableCharacters.filter((character) => character.campaignUse !== "supporting");
  if (playable.length) {
    const names = make(document, "ul");
    for (const character of playable) names.append(make(document, "li", "", character.name));
    body.append(make(document, "h3", "", "Available characters"), names);
  }
  return dialog;
}

export function openAboutDialog(slot: HTMLElement, opener: HTMLElement | null, load: () => Promise<MetaResponse | null>): ToolDialog {
  const dialog = openToolDialog(slot, opener, { label: "About Infinite Quest Nexus" });
  const { document, body } = dialog;
  dialog.say("Loading application information…");
  void load().catch(() => null).then((about) => {
    if (!dialog.isOpen()) return;
    if (!about) { dialog.say("Application information could not be loaded."); return; }
    dialog.say("");
    const { name, version, commit, builtAt } = about.application;
    for (const line of [name, `Version ${version}`, commit ? `Commit ${commit}` : "Commit unavailable.", builtAt ? `Built ${builtAt}` : "Build time unavailable."]) body.append(make(document, "p", "", line));
  });
  return dialog;
}

/** What this page did since it was opened. */
export function openActivityDialog(slot: HTMLElement, opener: HTMLElement | null, options: Readonly<{
  records: () => readonly StoryActivityRecord[];
  copy: () => Promise<boolean>;
  clear: () => void;
}>) {
  const dialog = openToolDialog(slot, opener, { label: "Activity Log" });
  const { document, body, footer } = dialog;
  const copy = actionButton(document, "copy-activity-diagnostics", "Copy diagnostics"), clear = actionButton(document, "clear-activity", "Clear log", "quiet");
  footer.append(clear, copy);
  const update = () => {
    const records = options.records();
    copy.disabled = clear.disabled = !records.length;
    if (!records.length) { body.replaceChildren(make(document, "p", "", "No activity recorded this session.")); return; }
    const list = make(document, "ol", "story-activity-log");
    for (const record of records) {
      const entry = make(document, "li");
      entry.append(make(document, "strong", "", record.title), make(document, "p", "", record.detail || `${record.category} · ${record.timestamp}`));
      list.append(entry);
    }
    body.replaceChildren(list);
  };
  copy.addEventListener("click", () => { void options.copy().then((copied) => dialog.say(copied ? "Activity diagnostics copied." : "The diagnostics could not be copied.")); });
  clear.addEventListener("click", () => { options.clear(); dialog.say("Activity log cleared."); });
  update();
  return { ...dialog, update };
}

/** Goes back to an earlier turn, in a new campaign or in this one. */
export function openRestartDialog(slot: HTMLElement, opener: HTMLElement | null, options: Readonly<{
  turnNumber: number;
  generating: () => boolean;
  restart: (operation: "branch" | "rewind") => Promise<boolean>;
  onClose: () => void;
}>) {
  const { turnNumber, onClose } = options;
  const dialog = openToolDialog(slot, opener, { label: `Restart from Turn ${turnNumber}`, onClose });
  const { document, body } = dialog;
  let busy = false;
  const buttons: ButtonControl[] = [];
  /** A turn began or ended while the dialog is open. */
  const update = () => { for (const button of buttons) button.disabled = busy || options.generating(); };
  const choice = (operation: "branch" | "rewind", label: string, text: string) => {
    const button = actionButton(document, `${operation}-from-turn`, label, operation === "rewind" ? "danger" : "secondary");
    button.dataset.turnNumber = String(turnNumber);
    buttons.push(button);
    button.addEventListener("click", () => {
      if (button.disabled) return;
      busy = true;
      update();
      void options.restart(operation).catch(() => false).then((done) => {
        busy = false;
        update();
        if (done) dialog.close(); else void focusWhenReady(button);
      });
    });
    const section = make(document, "section", "story-restart-choice");
    section.append(make(document, "p", "", text), button);
    return section;
  };
  body.append(
    choice("branch", "Branch from Here", `Makes a new campaign that continues after Turn ${turnNumber}. This campaign stays as it is.`),
    choice("rewind", "Rewind Here", `Goes back to Turn ${turnNumber} in this campaign. Every later turn is removed from the story.`)
  );
  update();
  return { ...dialog, update };
}
