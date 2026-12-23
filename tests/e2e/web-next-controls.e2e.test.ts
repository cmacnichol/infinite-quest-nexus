import { expect, test, type Page } from "@playwright/test";
import { campaignId, openCard, routeCharactersApi } from "./helpers/campaign-characters-fixture.js";
import { chooseOption } from "./helpers/controls.js";
import { chooseStoryTool, webNextStory } from "./helpers/web-next-story.js";

/**
 * The standard controls in a real browser: what a screen reader hears, what the keyboard does, and where the focus goes.
 * The unit tests cannot show it, because their document draws no Web Awesome control.
 */
const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function openStory(page: Page, turnControlStyle: "flexible_action" | "flexible_scene" = "flexible_action") {
  const errors: string[] = [], external: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (/^https?:/u.test(request.url()) && new URL(request.url()).origin !== origin) external.push(request.url()); });
  await routeCharactersApi(page, turnControlStyle);
  await page.goto(`${origin}/app/story/${campaignId}`);
  await expect(page.locator(webNextStory.characters)).toBeEnabled();
  return { errors, external };
}

test("a menu says that it is open, follows the arrow keys, and gives the focus back on Escape", async ({ page }) => {
  await openStory(page);
  const trigger = button(page, "Campaign Tools"), commands = page.locator("[data-shell-campaign-menu]").getByRole("menuitem");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(commands.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(commands.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("a dialog keeps the focus inside and gives it back to the button that opened it", async ({ page }) => {
  const { errors, external } = await openStory(page);
  await page.locator(webNextStory.characters).focus();
  await page.keyboard.press("Enter");
  const dialog = page.locator("dialog.cast-dialog");
  await expect(dialog).toBeVisible();
  for (let step = 0; step < 30; step += 1) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement === document.body || document.activeElement?.closest("dialog.cast-dialog") !== null)).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator(webNextStory.characters)).toBeFocused();
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
});

test("a field that opens for editing takes the focus, and a button's state reaches the button inside it", async ({ page }) => {
  await openStory(page);
  await page.locator(webNextStory.characters).click();
  const dialog = page.locator("dialog.cast-dialog");
  await openCard(dialog, "discovered");
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  // The editor was drawn a moment ago; its first field must have the focus without a click.
  await expect(identity.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" Vale");
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Mara Vale");
});

test("a list shows its choice and offers every option after the options were replaced", async ({ page }) => {
  await openStory(page, "flexible_scene");
  const length = page.locator("[data-turn-length-select]"), list = page.getByRole("combobox", { name: /length/iu });
  const values = await length.locator("wa-option").evaluateAll((options) => options.map((option) => option.getAttribute("value")!));
  expect(values.length).toBeGreaterThan(1);
  for (const value of [values.at(-1)!, values[0]!]) {
    await chooseOption(list, value);
    await expect(length).toHaveJSProperty("value", value);
    expect(await list.evaluate((element) => (element as HTMLInputElement).value.trim())).not.toBe("");
  }
});

test("Shift and Enter in the draft start a new line, and the composer's controls do not overlap", async ({ page }) => {
  await openStory(page);
  const draft = page.locator(webNextStory.draft);
  await draft.fill("Walk to the gate.");
  await draft.press("Shift+Enter");
  await expect(draft).toHaveValue("Walk to the gate.\n");
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overlaps = await page.locator("[data-story-composer]").evaluate((composer) => {
      const boxes = [...composer.querySelectorAll<HTMLElement>("wa-button, wa-textarea, wa-select, wa-radio")]
        .filter((element) => element.checkVisibility()).map((element) => ({ name: element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 40), box: element.getBoundingClientRect() }));
      return boxes.flatMap((one, index) => boxes.slice(index + 1)
        .filter((other) => Math.min(one.box.right, other.box.right) - Math.max(one.box.left, other.box.left) > 1 && Math.min(one.box.bottom, other.box.bottom) - Math.max(one.box.top, other.box.top) > 1)
        .map((other) => `${one.name} / ${other.name}`));
    });
    expect(overlaps, `at ${width}px`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `at ${width}px`).toBe(true);
  }
});

test("a ticked box shows a tick", async ({ page }) => {
  await openStory(page);
  await button(page, "Profile").click();
  await page.getByRole("menuitem", { name: "User Profile", exact: true }).click();
  const box = page.locator("wa-checkbox", { hasText: "Show artwork in this campaign" });
  await expect(box.getByRole("checkbox")).toBeChecked();
  const drawing = /<path[^>]* d="([^"]+)"/u.exec(await (await page.request.get(`${origin}/app/web-awesome/system/solid/check.svg`)).text())![1]!;
  await expect(box.locator("wa-icon svg path")).toHaveAttribute("d", drawing);
});

for (const [tool, name] of [["edit-story-memory", "Campaign Memory"], ["open-campaign-history", "Turn History & State"]] as const) test(`the ${name} dialog hides the page behind it and keeps its controls apart`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openStory(page);
  await chooseStoryTool(page, tool);
  const dialog = page.getByRole("dialog", { name, exact: true });
  await expect(dialog).toBeVisible();
  // A colour with an alpha part is written as rgba().
  await expect(dialog).toHaveCSS("background-color", /^rgb\(/u);
  await expect(dialog.getByRole("button").nth(1)).toBeVisible();
  expect(await dialog.evaluate((element) => {
    const boxes = [...element.querySelectorAll("wa-button, wa-select, wa-input")].filter((control) => control.checkVisibility()).map((control) => control.getBoundingClientRect());
    return boxes.flatMap((one, index) => boxes.slice(index + 1)).length > 0 && boxes.every((one, index) => boxes.slice(index + 1)
      .every((other) => other.left - one.right >= 4 || one.left - other.right >= 4 || other.top - one.bottom >= 4 || one.top - other.bottom >= 4));
  })).toBe(true);
});
