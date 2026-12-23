import type { Page } from "@playwright/test";

/**
 * The Web-Next Story page's controls. Each selector ends at the native element inside the Web Awesome control,
 * so `fill`, `toHaveValue`, `toBeDisabled` and `toBeFocused` work as they do on a plain control.
 */
export const webNextStory = {
  draft: ".story-draft-field textarea",
  submit: "[data-continue-story] button",
  retry: "[data-retry-turn] button",
  choice: "[data-inline-choice] button",
  characters: '[data-shell-command="open-characters"] button',
  tools: "[data-shell-campaign-menu] .command-menu__trigger button"
} as const;

export const storyInputMode = (page: Page, mode: "action" | "scene") => page.locator(`.story-input-mode-control wa-radio[value="${mode}"]`);

/** Opens Campaign Tools and chooses a command by its id. */
export async function chooseStoryTool(page: Page, command: string): Promise<void> {
  await page.locator(webNextStory.tools).click();
  await page.locator(`[data-shell-campaign-menu] wa-dropdown-item[value="${command}"]`).click();
}
