import { createButton, type ButtonControl } from "./ui/controls";

/** Something that the player can do with a saved proposal. A stopped step has its own Retry, which names the step in `stageId`. */
export type AuthoringCommand = Readonly<{ action: string; label: string; disabled: boolean; stageId?: string }>;

/**
 * Shows `commands` as the buttons of `host`. The job session reports after every poll, also when nothing changed, so a button
 * stays the same element while its command is offered. A new one would lose the focus, and could be read aloud again.
 */
export function showAuthoringCommands(host: HTMLElement, commands: readonly AuthoringCommand[]): void {
  const shown = [...host.children] as ButtonControl[];
  const buttons = commands.map(({ action, label, disabled, stageId }) => {
    let button = shown.find(({ dataset, textContent }) => dataset.action === action && dataset.stageId === stageId && textContent === label);
    if (!button) {
      button = createButton(host.ownerDocument, label);
      button.dataset.action = action;
      if (stageId) button.dataset.stageId = stageId;
    }
    button.disabled = disabled;
    return button;
  });
  for (const button of shown) if (!buttons.includes(button)) button.remove();
  // A button that is in its place is left there, because moving it takes the focus away too.
  buttons.forEach((button, index) => { if (host.children[index] !== button) host.insertBefore(button, host.children[index] ?? null); });
}
