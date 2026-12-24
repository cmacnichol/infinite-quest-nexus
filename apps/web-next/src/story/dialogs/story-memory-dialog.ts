import type { StoryMemorySettings } from "@infinite-quest/contracts";
import { createSelect } from "../../ui/controls.js";
import { actionButton, make } from "../dom.js";
import { openToolDialog } from "./tool-dialog.js";

const LEVELS = [["off", "Off"], ["standard", "Standard"], ["enhanced", "Enhanced"], ["max", "Max"]] as const;

const guidance = (settings: StoryMemorySettings): string => settings.reviewMode === "enforce"
  ? "Max reviews continuity, attempts a repair, and blocks unresolved conflicts. Your Story context limit still applies."
  : `This campaign's current review mode is ${settings.reviewMode}. Max behavior follows the server's current review mode. Your Story context limit still applies.`;

/** How much of the earlier story the next turns are written with. */
export function openStoryMemoryDialog(slot: HTMLElement, opener: HTMLElement | null, options: Readonly<{
  settingsHref: string;
  load: () => Promise<StoryMemorySettings>;
  save: (level: StoryMemorySettings["level"]) => Promise<unknown>;
  onSaved: () => void;
}>) {
  let closed = false;
  const dialog = openToolDialog(slot, opener, { label: "Campaign Memory", onClose: () => { closed = true; } });
  const { document } = dialog;
  const link = make(document, "a", "", "Campaign settings");
  link.href = options.settingsHref;
  dialog.body.append(link);
  dialog.say("Loading campaign memory settings…");

  void options.load().then((settings) => {
    if (closed) return;
    dialog.say("");
    const level = createSelect(document, "Memory level", LEVELS.map(([value, label]) => ({ value, label, disabled: !settings.availableLevels.includes(value) })), settings.level);
    level.dataset.storyMemoryLevel = "";
    const save = actionButton(document, "save-story-memory", "Save Campaign Memory", "primary");
    dialog.body.append(level, make(document, "p", "", guidance(settings)),
      make(document, "p", "", "This applies to newly queued turns. Existing jobs keep their saved memory policy. Your story draft is unchanged."));
    dialog.footer.append(save);
    const chosen = () => settings.availableLevels.find((value) => value === level.value);
    const update = () => { save.disabled = level.disabled || !chosen(); };
    level.addEventListener("change", update);
    save.addEventListener("click", () => {
      const next = chosen();
      if (save.disabled || !next) return;
      level.disabled = true;
      update();
      dialog.say("");
      void options.save(next).then(() => { if (!closed) { dialog.close(); options.onSaved(); } }, () => {
        level.disabled = false;
        update();
        dialog.say("Campaign memory could not be saved. Your story draft is preserved.");
      });
    });
    update();
  }, () => dialog.say("Campaign memory settings could not be loaded. Your story draft is preserved."));
  return dialog;
}
