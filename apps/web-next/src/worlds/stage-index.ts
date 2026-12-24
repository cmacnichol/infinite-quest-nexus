import type { ButtonControl } from "../ui/controls.js";

export type StageState = "current" | "completed" | "revisitable" | "upcoming";

/** Shows in the list of steps how far the player is. A step that is still to come cannot be opened. */
export function showStageState(item: ButtonControl, state: StageState): void {
  const index = item.parentElement;
  item.dataset.stageState = state;
  item.disabled = state === "upcoming";
  item.querySelector("[data-stage-completion]")?.remove();
  if (state === "completed") {
    const completion = item.ownerDocument.createElement("span");
    completion.className = "visually-hidden";
    completion.dataset.stageCompletion = "";
    completion.textContent = "Completed: ";
    item.prepend(completion);
  }
  if (state !== "current") {
    item.removeAttribute("aria-current");
    return;
  }
  item.setAttribute("aria-current", "step");
  // On a phone the list is one row that scrolls.
  if (index) index.scrollLeft = item.offsetLeft - (index.clientWidth - item.offsetWidth) / 2;
}
