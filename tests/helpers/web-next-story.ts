/** Selectors for the Story page's controls. In linkedom a Web Awesome control is a plain element whose properties are set directly. */
export const STORY = {
  draft: "wa-textarea",
  draftCount: ".story-draft-count",
  clearDraft: ".story-clear-draft",
  status: "[data-composer-status]",
  submit: "[data-continue-story]",
  retry: "[data-retry-turn]",
  length: "[data-turn-length-select]",
  inputMode: ".story-input-mode-control wa-radio-group",
  choice: "[data-inline-choice]",
  context: "[data-story-context]",
  history: "[data-history]",
  tools: "[data-shell-campaign-menu] .command-menu__trigger",
  characters: '[data-shell-command="open-characters"]'
} as const;

export type StoryControl = HTMLElement & { value: string; disabled: boolean };

export function storyControl(root: ParentNode, name: keyof typeof STORY): StoryControl {
  const control = root.querySelector<StoryControl>(STORY[name]);
  if (!control) throw new Error(`The Story page has no ${name} control.`);
  return control;
}

/** Sets a control as the user does: its value, then the event that Web Awesome sends. */
export function setStoryControl(root: ParentNode, name: "draft" | "length" | "inputMode", value: string): StoryControl {
  const control = storyControl(root, name);
  control.value = value;
  control.dispatchEvent(new (control.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event(name === "draft" ? "input" : "change", { bubbles: true }));
  return control;
}

/** The labels of the Campaign Tools menu, with the commands behind them. */
export function storyTools(root: ParentNode): ReadonlyMap<string, HTMLElement> {
  return new Map([...root.querySelectorAll<HTMLElement>("[data-shell-campaign-menu] wa-dropdown-item")].map((item) => [item.getAttribute("value") ?? "", item]));
}

/** Chooses a command of the Campaign Tools menu, which must be there and enabled. */
export function chooseStoryTool(root: ParentNode, command: string): void {
  const item = storyTools(root).get(command);
  if (!item || item.hasAttribute("disabled")) throw new Error(`Campaign Tools does not offer ${command}.`);
  const { CustomEvent } = item.ownerDocument.defaultView as unknown as { CustomEvent: typeof globalThis.CustomEvent };
  item.closest("wa-dropdown")!.dispatchEvent(new CustomEvent("wa-select", { detail: { item: { value: command } } }));
}
