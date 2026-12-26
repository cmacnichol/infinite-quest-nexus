import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { captureEvidence } from "./helpers/evidence.js";
import { tabTo } from "./helpers/keyboard.js";
import { installStoryReader, sceneText, type StoryReaderOptions } from "./helpers/story-reader-fixture.js";
import { chooseStoryTool, webNextStory } from "./helpers/web-next-story.js";

const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };

const context = (page: Page) => page.locator("[data-story-context]");
const bar = (page: Page) => page.locator("[data-story-reader-toolbar]");
const scene = (page: Page, turnNumber: number) => page.locator(`[data-story-leaf][data-turn-number="${turnNumber}"]`);
const draft = (page: Page) => page.locator(webNextStory.draft);
const notice = (page: Page) => page.locator("[data-story-notice]");
const preview = (page: Page) => page.locator("[data-story-generation-preview]");
const go = (page: Page, name: string) => bar(page).getByRole("button", { name, exact: true }).click();
const top = async (item: Locator) => (await item.boundingBox())!.y;
const sent = (story: Awaited<ReturnType<typeof open>>) => story.writes.filter(({ path }) => /\/generations(?:\/retry-latest)?$/u.test(path));

/** Goes to a turn through the history dialog. */
async function openTurn(page: Page, turnNumber: number) {
  await bar(page).getByRole("button", { name: "History", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Turn History & State", exact: true });
  await dialog.getByRole("textbox", { name: /turn/iu }).last().fill(String(turnNumber));
  await page.keyboard.press("Enter");
  await expect(context(page)).toContainText(`Turn ${turnNumber} of`);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}
/** Turns continuous reading on or off in the profile. The menu for that is at the top of the page. */
async function changeContinuousReading(page: Page) {
  await page.getByRole("button", { name: "Profile", exact: true }).click();
  await page.getByRole("menuitem", { name: "User Profile", exact: true }).click();
  const profile = page.getByRole("dialog", { name: "User Profile", exact: true });
  const saved = page.waitForResponse((response) => response.url().endsWith("/users/me/profile") && response.request().method() === "PATCH");
  await profile.locator("[data-profile='continuous-reading']").click();
  await saved;
  await page.keyboard.press("Escape");
  await expect(profile).toBeHidden();
}
async function open(page: Page, options: StoryReaderOptions & { size?: typeof desktop; turn?: number } = {}) {
  await page.setViewportSize(options.size ?? desktop);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const story = await installStoryReader(page, options);
  await page.goto(story.url(options.turn));
  // A turn that is being written has a page of its own, which begins without any text.
  await expect(options.writing ? preview(page) : page.locator(".story-narration").first()).toBeVisible();
  await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
  return { ...story, errors };
}

/** The paragraph below the bar and how far it is from it. */
const readingPlace = (page: Page) => page.evaluate(() => {
  const line = document.querySelector("[data-story-reader-toolbar]")!.getBoundingClientRect().bottom;
  const paragraphs = [...document.querySelectorAll<HTMLElement>(":is([data-story-leaf], [data-story-generation-preview]) .story-narration")];
  const index = paragraphs.findIndex((paragraph) => paragraph.getBoundingClientRect().bottom > line);
  return { text: paragraphs[index]?.textContent, from: Math.round(paragraphs[index]!.getBoundingClientRect().top - line) };
});

test.describe("the page", () => {
  // The Nexus reader began its text 346 pixels down on a desktop and 497 on a phone.
  for (const [name, size, limit] of [["desktop", desktop, 346], ["phone", phone, 497]] as const) test(`puts the story near the top on a ${name}`, async ({ page }, info) => {
    await open(page, { size });
    const text = page.locator(".story-narration").first();
    expect(await top(text)).toBeLessThan(limit);
    await expect(text).toHaveCSS("font-size", "18px");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    if (name === "phone") for (const button of await page.locator("[data-story-reader] wa-button").all()) {
      if (await button.isVisible()) expect((await button.boundingBox())!.height, await button.textContent() ?? "").toBeGreaterThanOrEqual(43.5);
    }
    await captureEvidence(page, { path: info.outputPath(`reader-${name}.png`) });
  });

  for (const [name, size] of [["desktop", desktop], ["phone", phone]] as const) test(`keeps the turn buttons in reach through a long scene on a ${name}`, async ({ page }) => {
    await open(page, { size, settings: { readerPreferences: { fontSizePx: 22, lineHeight: 1.9 } } });
    await page.mouse.move(size.width / 2, size.height / 2);
    await page.mouse.wheel(0, 700);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(200);
    await expect(bar(page)).toBeInViewport({ ratio: 1 });
    await go(page, "Previous");
    await expect(context(page)).toHaveText("Turn 11 of 12");
    const { y, height } = (await bar(page).boundingBox())!;
    // The new scene begins below the bar and near it.
    await expect.poll(() => top(scene(page, 11))).toBeGreaterThanOrEqual(y + height - 1);
    expect(await top(scene(page, 11))).toBeLessThan(size.height / 2);
  });

  test("follows the saved reading settings, also when they change while the story is open", async ({ page }, info) => {
    await open(page, { settings: { readerPreferences: { theme: "sepia", fontSizePx: 20, areaWidth: "full", widthCh: "full" } } });
    const text = page.locator(".story-narration").first();
    await expect(text).toHaveCSS("font-size", "20px");
    expect((await text.boundingBox())!.width).toBeGreaterThan(1_100);
    const colors = () => page.locator(".story-reader").evaluate((element) => { const { color, backgroundColor } = getComputedStyle(element); return `${color} on ${backgroundColor}`; });
    const sepia = await colors();
    await captureEvidence(page, { path: info.outputPath("reader-sepia.png") });

    await page.getByRole("button", { name: "Profile", exact: true }).click();
    await page.getByRole("menuitem", { name: "User Profile", exact: true }).click();
    const profile = page.getByRole("dialog", { name: "User Profile", exact: true });
    const saved = page.waitForResponse((response) => response.url().endsWith("/users/me/profile"));
    await profile.getByRole("radio", { name: "Same as the app", exact: true }).click();
    await saved;
    await expect.poll(colors).not.toBe(sepia);
    await expect(context(page)).toHaveText("Turn 12 of 12");
  });

  test("moves the text while a slider in the Reading panel moves, and saves where it stops", async ({ page }, info) => {
    const story = await open(page, { pictures: [12] });
    const saves = () => story.writes.filter(({ path }) => path.endsWith("/users/me/profile")).map(({ body }) => body);
    const text = page.locator(".story-narration").first();
    const textWidth = async () => (await text.boundingBox())!.width;
    const before = await textWidth();
    await go(page, "Reading");
    const panel = page.getByRole("region", { name: "Reading appearance", exact: true });
    await expect(panel.getByRole("button", { name: "Close Reading appearance", exact: true })).toBeFocused();
    expect(await textWidth()).toBeCloseTo(before, 0);

    const width = panel.getByRole("slider", { name: "Column width", exact: true });
    await expect(width).toHaveAttribute("aria-valuetext", "about 105 letters per line");
    const thumb = (await width.boundingBox())!;
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
    await page.mouse.down();
    await page.mouse.move(thumb.x - 60, thumb.y + thumb.height / 2, { steps: 5 });
    // The button is still held, so nothing has been saved, but the story shows it.
    await expect.poll(textWidth).toBeLessThan(before - 80);
    await page.mouse.up();
    await expect(panel.getByRole("status")).toHaveText("Saved.");
    const narrow = saves().at(-1) as { settings: { readerPreferences: { widthCh: number } } };
    expect(narrow.settings.readerPreferences.widthCh).toBeLessThan(72);
    expect(Object.keys(narrow.settings)).toEqual(["readerPreferences"]);

    const saved = saves().length;
    await panel.getByRole("slider", { name: "Text size", exact: true }).focus();
    for (let press = 0; press < 4; press += 1) await page.keyboard.press("ArrowRight");
    await expect(text).toHaveCSS("font-size", "22px");
    await expect.poll(() => saves().length).toBe(saved + 1);
    await panel.getByRole("radio", { name: "Black", exact: true }).click();
    await expect(page.locator(".story-reader")).toHaveCSS("background-color", "rgb(0, 0, 0)");
    await captureEvidence(page, { path: info.outputPath("reading-panel.png") });

    // The story can still be used.
    await draft(page).fill("Row on.");
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: "Back to standard", exact: true }).click();
    await expect(text).toHaveCSS("font-size", "18px");
    expect(await textWidth()).toBeCloseTo(before, 0);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(bar(page).getByRole("button", { name: "Reading", exact: true })).toBeFocused();
  });

  test("keeps the whole text beside the Reading panel in a wide window", async ({ page }) => {
    await open(page, { size: { width: 1920, height: 1000 }, settings: { readerPreferences: { areaWidth: "full", widthCh: "full" } } });
    const text = page.locator(".story-narration").first();
    const wide = (await text.boundingBox())!.width;
    await go(page, "Reading");
    const panel = (await page.getByRole("region", { name: "Reading appearance", exact: true }).boundingBox())!, beside = (await text.boundingBox())!;
    expect(beside.x + beside.width).toBeLessThanOrEqual(panel.x);
    await page.keyboard.press("Escape");
    expect((await text.boundingBox())!.width).toBeCloseTo(wide, 0);
  });

  test("gives a finger room on the sliders of the Reading panel on a phone, and leaves out the width", async ({ page }, info) => {
    await open(page, { size: phone });
    await go(page, "Reading");
    const panel = page.getByRole("region", { name: "Reading appearance", exact: true });
    await expect(panel.getByRole("slider", { name: "Text size", exact: true })).toBeVisible();
    await expect(panel.locator("[data-reading-field=width]")).toBeHidden();
    // The part of a slider that can be pressed is inside the control.
    for (const slider of await panel.locator("wa-slider:visible").all()) {
      expect(await slider.evaluate((element) => element.shadowRoot!.querySelector("[part~=slider]")!.getBoundingClientRect().height)).toBeGreaterThanOrEqual(43.5);
    }
    // The story can be read above the panel.
    expect((await panel.boundingBox())!.y).toBeGreaterThan(phone.height * 0.45);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await captureEvidence(page, { path: info.outputPath("reading-panel-phone.png") });
    // No part of the turn bar covers another one or leaves the bar, also on a narrow phone in a long story.
    await page.setViewportSize({ width: 360, height: 740 });
    for (const turn of ["Turn 12 of 12", "Turn 1128 of 1204"]) {
      const { row, parts } = await bar(page).evaluate((element, text) => {
        element.querySelector("[data-story-context]")!.textContent = text;
        const box = (part: Element | Range) => { const { left, right, top, bottom } = part.getBoundingClientRect(); return { left, right, top, bottom }; };
        return { row: box(element), parts: [...element.children].map((part) => {
          const range = document.createRange();
          range.selectNodeContents(part);
          return box(part.localName === "p" ? range : part);
        }) };
      }, turn);
      expect(row.bottom - row.top, turn).toBeLessThan(52);
      parts.forEach((part, index) => {
        expect(part.left, turn).toBeGreaterThanOrEqual((parts[index - 1]?.right ?? row.left) - 0.5);
        expect(part.right, turn).toBeLessThanOrEqual(row.right + 0.5);
        expect(part.top, turn).toBeGreaterThanOrEqual(row.top - 0.5);
        expect(part.bottom, turn).toBeLessThanOrEqual(row.bottom + 0.5);
      });
    }
    await captureEvidence(page, { path: info.outputPath("turn-bar-narrow.png") });
  });

  for (const theme of ["light", "sepia", "black"] as const) test(`gives every text of a ${theme} reader enough contrast on a ${theme === "black" ? "light" : "dark"} page`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme === "black" ? "light" : "dark" });
    await open(page, { settings: { readerPreferences: { theme } } });
    await draft(page).fill("A draft with words.");
    await page.mouse.move(2, 2);
    const weak = () => page.locator(".story-reader").evaluate((reader) => {
      const luminance = (color: string) => {
        const [red, green, blue] = color.match(/[\d.]+/gu)!.slice(0, 3).map((part) => { const value = Number(part) / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
      };
      const parent = (element: Element): Element | null => element.assignedSlot ?? element.parentElement ?? ((element.getRootNode() as ShadowRoot).host ?? null);
      const behind = (element: Element | null): string => {
        for (let current = element; current; current = parent(current)) {
          const { backgroundColor } = getComputedStyle(current);
          if (!/^rgba\(.+, 0\)$/u.test(backgroundColor)) return backgroundColor;
        }
        return "rgb(255, 255, 255)";
      };
      const found: string[] = [];
      const visit = (root: ParentNode) => {
        for (const element of root.querySelectorAll<HTMLElement>("*")) {
          if (element.shadowRoot) visit(element.shadowRoot);
          const field = element.matches("input:not([type=radio]), textarea") ? (element as HTMLInputElement).value : "";
          const text = field || [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("").trim();
          if (!text || element.matches("style, script, :disabled, [disabled], [disabled] *") || (element.getRootNode() as ShadowRoot).host?.matches("[disabled]")) continue;
          if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !element.getBoundingClientRect().width) continue;
          const [one, other] = [luminance(getComputedStyle(element).color), luminance(behind(element))];
          const contrast = (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
          if (contrast < 4.5) found.push(`${text.slice(0, 40)}: ${contrast.toFixed(2)}`);
        }
      };
      visit(reader);
      return found;
    });
    await expect.poll(weak).toEqual([]);
  });

  test("puts pictures beside their passages in a narrow window too", async ({ page }) => {
    // The width of a page that shares the screen with another program.
    await open(page, { pictures: [12], size: { width: 900, height: 900 } });
    const passages = page.locator(".story-passage");
    await expect(passages).toHaveCount(2);
    for (const passage of await passages.all()) {
      const [image, text] = [(await passage.locator("img").boundingBox())!, (await passage.locator(".story-prose").boundingBox())!];
      expect(image.x).toBeGreaterThanOrEqual(text.x + text.width);
      expect(Math.abs(image.y - text.y)).toBeLessThan(20);
      expect(text.width).toBeGreaterThan(440);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  test("puts pictures beside their passages, and between them on a phone", async ({ page }, info) => {
    await open(page, { pictures: [12] });
    const picture = page.locator("[data-story-leaf] img").first(), passage = page.locator(".story-narration").first();
    await expect(picture).toBeVisible();
    const [image, text] = [(await picture.boundingBox())!, (await passage.boundingBox())!];
    expect(image.x).toBeGreaterThanOrEqual(text.x + text.width);
    expect(Math.abs(image.y - text.y)).toBeLessThan(60);
    await captureEvidence(page, { path: info.outputPath("reader-pictures.png") });

    await page.setViewportSize(phone);
    await expect.poll(async () => (await picture.boundingBox())!.x < 40).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  for (const [name, size] of [["desktop", desktop], ["phone", phone]] as const) test(`writes the description of a picture again and waits for the player on a ${name}`, async ({ page }, info) => {
    const story = await open(page, { pictures: [12], size });
    const requests = () => story.writes.filter(({ path }) => path.includes("/illustration-segments/")).map(({ path, body }) => ({ kind: path.split("/").at(-1), body }));
    await page.getByRole("button", { name: "Change picture", exact: true }).first().click();
    await page.getByText("Describe it differently…", { exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Describe the picture", exact: true });
    const text = dialog.getByRole("textbox", { name: "What the picture shows", exact: true });
    await expect(text).toHaveValue("A ferryman on a dark pier, with a lantern between two people.");
    await captureEvidence(page, { path: info.outputPath(`picture-dialog-${name}.png`) });

    await dialog.getByRole("button", { name: "Write the description again", exact: true }).click();
    await expect(text).toHaveValue(/^Art style: Ink wash\n\nMedium shot, two people\. A woman with silver hair/u);
    await expect(dialog).toContainText("This is the new description. The picture is not made yet.");
    await expect(dialog.getByRole("button", { name: "Back to the earlier text", exact: true })).toBeVisible();
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await captureEvidence(page, { path: info.outputPath(`picture-dialog-new-${name}.png`) });
    expect(requests()).toEqual([{ kind: "description", body: null }]);

    await text.fill("Two people on a dark pier.");
    await dialog.getByRole("button", { name: "Make this picture again", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(requests().at(-1)).toEqual({ kind: "images", body: { prompt: "Two people on a dark pier.", variantIndex: 0, describesPeople: true,
      describedPeople: [{ characterId: null, look: "a woman with silver hair in an oilskin coat" }] } });
    expect(story.errors).toEqual([]);
  });
});

test.describe("going through the story", () => {
  test("goes back and forth without sending anything or losing the draft", async ({ page }) => {
    const story = await open(page);
    await expect(bar(page).getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    await draft(page).fill("Something for later.");
    await go(page, "Previous");
    await expect(scene(page, 11)).toBeVisible();
    await expect(page.locator("[data-composer-root]")).toBeHidden();
    await expect(page.locator("[data-story-earlier]")).toContainText("The story continues after Turn 12.");
    await go(page, "Next");
    await expect(context(page)).toHaveText("Turn 12 of 12");
    await expect(draft(page)).toHaveValue("Something for later.");
    expect(sent(story)).toEqual([]);

    await page.goto(story.url(1));
    await expect(context(page)).toHaveText("Turn 1 of 12");
    await expect(bar(page).getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
    await go(page, "Latest");
    await expect(context(page)).toHaveText("Turn 12 of 12");
    // A reload stays at the turn that was read last, not at the one that the address once named.
    expect(new URL(page.url()).search).toBe("");
  });

  test("finds an old turn by its words and opens it with the keyboard", async ({ page }, info) => {
    const story = await open(page, { turnCount: 120 });
    await draft(page).fill("Something for later.");
    const opener = bar(page).getByRole("button", { name: "History", exact: true });
    await tabTo(page, opener);
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Turn History & State", exact: true });
    await expect(dialog).toContainText("Showing 50 of 120 turns.");
    await dialog.getByRole("searchbox", { name: "Search all turns" }).fill("scene 17 ");
    await expect(dialog).toContainText("Showing 1 matching turn.");
    await captureEvidence(page, { path: info.outputPath("history-search.png") });
    await tabTo(page, dialog.locator('.story-history-turn[data-turn-number="17"]'));
    await page.keyboard.press("Enter");
    await tabTo(page, dialog.getByRole("button", { name: "Read Turn 17", exact: true }));
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(scene(page, 17)).toBeVisible();
    await expect(context(page)).toHaveText("Turn 17 of 120");

    await opener.click();
    await dialog.getByRole("textbox", { name: /turn/iu }).last().fill("999");
    await page.keyboard.press("Enter");
    await expect(dialog).toContainText("Enter a turn from 1 to 120.");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(context(page)).toHaveText("Turn 17 of 120");
    await expect(opener).toBeFocused();
    expect(sent(story)).toEqual([]);
  });

  test("opens where the reader left off, to the line", async ({ page }) => {
    // The scene is longer than this window, as most are.
    const story = await open(page, { turn: 5, size: { width: 1440, height: 560 }, settings: { readerPreferences: { fontSizePx: 22, lineHeight: 1.9 } } });
    await page.mouse.move(700, 400);
    await page.mouse.wheel(0, 280);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(280);
    // The place is saved once the page has been still for a moment.
    await page.waitForTimeout(500);
    const left = await readingPlace(page);
    await page.goto(story.url());
    await expect(notice(page)).toContainText("Resumed reading at Turn 5.");
    await expect.poll(() => readingPlace(page).then(({ text }) => text)).toBe(left.text);
    expect(Math.abs((await readingPlace(page)).from - left.from)).toBeLessThanOrEqual(4);
    await notice(page).getByRole("button", { name: "Go to the latest turn", exact: true }).click();
    await expect(context(page)).toHaveText("Turn 12 of 12");
  });

  test("reads ten scenes in one page and adds older ones above without moving the text", async ({ page }) => {
    await open(page, { turnCount: 40, settings: { continuousReading: true } });
    const scenes = page.locator("[data-story-leaf]");
    await expect(scenes).toHaveCount(10);
    await expect(context(page)).toHaveText("Turn 40 of 40");
    await page.evaluate(() => scrollTo(0, 0));
    await expect(context(page)).toHaveText("Turn 31 of 40");
    const load = page.getByRole("button", { name: "Load older scenes", exact: true });
    await load.scrollIntoViewIfNeeded();
    const first = scene(page, 31).locator(".story-narration").first();
    const before = await top(first);
    await load.click();
    await expect(scene(page, 25)).toBeAttached();
    expect(await scenes.count()).toBeLessThanOrEqual(20);
    expect(Math.abs(await top(first) - before)).toBeLessThanOrEqual(4);
    await expect(first).toBeInViewport();
  });
});

test.describe("continuous reading", () => {
  test("keeps the scene that is being read when a new turn comes", async ({ page }) => {
    const story = await open(page, { turnCount: 40, settings: { continuousReading: true } });
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await expect(page.locator("[data-story-generation-preview]")).toBeVisible();
    await story.write("The boat turns.");
    await page.mouse.move(700, 400);
    await page.evaluate(() => scrollTo(0, 0));
    await expect(context(page)).toHaveText("Turn 31 of 40");
    const first = scene(page, 31).locator(".story-narration").first();
    const before = await top(first);
    await story.accept();
    await expect(notice(page)).toContainText("Turn 41 is ready.");
    await expect(context(page)).toHaveText("Turn 31 of 41");
    // The notice stands above the text and moves it by its own height at most.
    expect(Math.abs(await top(first) - before)).toBeLessThanOrEqual(120);
    await page.getByRole("button", { name: "Load newer scenes", exact: true }).click();
    await expect(scene(page, 41)).toContainText("The boat turns.");
  });

  test("stays at the scene that is being read when it is turned off", async ({ page }) => {
    await open(page, { turnCount: 120, turn: 30, settings: { continuousReading: true } });
    await page.getByRole("button", { name: "Load older scenes", exact: true }).click();
    await expect(scene(page, 21)).toBeAttached();
    // The menu is at the top of the page, so the first scene is the one being read there.
    await page.evaluate(() => scrollTo(0, 0));
    await expect(context(page)).toHaveText("Turn 21 of 120");
    await changeContinuousReading(page);
    await expect(page.locator("[data-story-leaf]")).toHaveCount(1);
    await expect(context(page)).toHaveText("Turn 21 of 120");
    await expect(scene(page, 21)).toContainText("scene 21 burn low");
  });

  test("shows the state of any turn on the page, and offers to restart from it", async ({ page }) => {
    await open(page, { turnCount: 120, turn: 17, settings: { continuousReading: true } });
    await page.getByRole("button", { name: "Load newer scenes", exact: true }).click();
    await scene(page, 18).getByRole("button", { name: "Inspect State", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Inspect State", exact: true })).toContainText("Historical State — Turn 18");
  });
});

test.describe("a turn that is finished right after it was sent", () => {
  for (const [device, size] of [["desktop", { width: 1280, height: 720 }], ["phone", { width: 393, height: 727 }]] as const) {
    test(`opens on a ${device}, and its words never go away`, async ({ page }) => {
      const story = await open(page, { size });
      await draft(page).fill("Row toward the third cross.");
      await draft(page).press("Enter");
      await expect(page.locator("[data-story-generation-preview]")).toBeVisible();
      await story.write("The boat turns.");
      const words = page.locator("[data-story-generation-preview] .story-prose, [data-turn-number='13'] .story-prose, [data-turn-number='13'] .story-narration").filter({ hasText: "The boat turns." }).first();
      await expect(words).toBeVisible();
      await page.evaluate(() => {
        const seen = window as unknown as { gone: number };
        seen.gone = 0;
        const look = () => { if (!document.querySelector("main")!.textContent!.includes("The boat turns.")) seen.gone += 1; requestAnimationFrame(look); };
        look();
      });
      await story.accept();
      await expect(context(page)).toHaveText("Turn 13 of 13");
      await expect(page.locator("[data-story-composer]")).toBeVisible();
      await expect(notice(page)).toBeHidden();
      expect(await page.evaluate(() => (window as unknown as { gone: number }).gone)).toBe(0);
    });
  }
});

test.describe("a draft", () => {
  test("is there again after a reload and gone once the turn is accepted", async ({ page }) => {
    const story = await open(page);
    await draft(page).fill("Row toward the third cross.");
    await expect(page.locator(".story-draft-saved")).toHaveText("Draft saved on this device");
    await page.reload();
    await expect(draft(page)).toHaveValue("Row toward the third cross.");

    await draft(page).press("Enter");
    await expect.poll(() => sent(story).length).toBe(1);
    await story.write(sceneText(13));
    await story.accept();
    await expect(context(page)).toHaveText("Turn 13 of 13");
    await expect(draft(page)).toHaveValue("");
    await page.reload();
    await expect(context(page)).toHaveText("Turn 13 of 13");
    await expect(draft(page)).toHaveValue("");
    expect(sent(story)).toHaveLength(1);
  });

  test("keeps the words that were typed right before the page closed", async ({ page }) => {
    await open(page);
    await draft(page).fill("Row");
    await expect(page.locator(".story-draft-saved")).toHaveText("Draft saved on this device");
    await draft(page).pressSequentially(" toward the third cross.");
    await page.reload();
    await expect(draft(page)).toHaveValue("Row toward the third cross.");
  });
});

test.describe("a turn that fails", () => {
  const failure = (page: Page) => page.locator("[data-start-failure]");
  const recovery = (page: Page) => page.locator("[data-story-recovery]");
  const refused = { status: 409, answer: { error: "Conflict", message: "Load matching records through TEXT_SCHEMA_VERIFICATION_FILE.", code: "required_response_schema_unverified",
    details: { code: "required_response_schema_unverified" }, correlationId: "fixture-refusal" } };

  for (const [mode, turnControlStyle] of [["game", "flexible_action"], ["storyteller", "flexible_scene"]] as const)
    for (const [name, size] of [["desktop", desktop], ["phone", phone]] as const)
      for (const theme of ["light", "dark"] as const) test(`says what happened and what to do next, in ${mode} on a ${name} in the ${theme} theme`, async ({ page }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        const story = await open(page, { size, turnControlStyle });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const text = "Row toward the third cross.";
        await draft(page).fill(text);
        story.troubleNextStart(refused);
        await page.locator(webNextStory.submit).click();
        const alert = failure(page).getByRole("alert");
        await expect(alert).toHaveText(/^The selected model cannot give the answer format.*then send the turn again\.$/u);
        await expect(alert).toBeInViewport({ ratio: 1 });
        // It is right above the button that sent the turn, and the text is still there.
        const button = (await page.locator(webNextStory.submit).boundingBox())!, box = (await failure(page).boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(button.y);
        expect(button.y - box.y - box.height).toBeLessThan(120);
        await expect(draft(page)).toHaveValue(text);
        await expect(failure(page).getByRole("link", { name: "Open provider settings", exact: true })).toHaveAttribute("href", /section=providers&returnTo=%2Fapp%2Fstory%2F/u);
        await expect(failure(page).getByText("TEXT_SCHEMA_VERIFICATION_FILE")).toBeHidden();
        await captureEvidence(page, { path: info.outputPath(`start-refused-${mode}-${name}-${theme}.png`) });

        await page.locator(webNextStory.submit).click();
        await expect(preview(page)).toBeVisible();
        await expect(failure(page)).toHaveCount(0);
        await story.write("The boat turns.");
        await story.fail({ code: "provider_authentication_failed", message: "The provider rejected the credentials." });
        await expect(recovery(page).getByRole("heading")).toHaveText("This turn was not finished");
        await expect(recovery(page).locator(".story-failure-cause")).toHaveText("The text provider did not accept the API key, or the key may not use this model.");
        await expect(recovery(page)).toContainText("Check the API key in the provider settings, discard this attempt, then start the turn again.");
        // The attempt keeps the old key, so it cannot succeed.
        await expect(recovery(page).getByRole("button")).toHaveCount(1);
        await expect(recovery(page).getByRole("button", { name: "Discard this attempt", exact: true })).toBeVisible();
        await expect(recovery(page).getByRole("link", { name: "Open provider settings", exact: true })).toBeInViewport();
        await expect(recovery(page).getByText("Attempt ID:")).toBeHidden();
        await captureEvidence(page, { path: info.outputPath(`failed-${mode}-${name}-${theme}.png`) });
        await recovery(page).getByText("Technical details", { exact: true }).click();
        await expect(recovery(page).getByText("Attempt ID: 55555555-5555-4555-8555-555555555555")).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
        if (name === "phone") for (const target of [recovery(page).getByRole("button"), recovery(page).getByRole("link")]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
        await captureEvidence(page, { path: info.outputPath(`failed-details-${mode}-${name}-${theme}.png`) });
        expect(story.errors).toEqual([]);
      });

  test("needs one press of Try again", async ({ page }) => {
    const story = await open(page);
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await story.fail({ code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying." });
    await expect(recovery(page)).toContainText("The text provider has received too many requests.Wait a minute, then try again.");
    await recovery(page).getByRole("button", { name: "Try again", exact: true }).click();
    await story.write("The boat turns.");
    await expect(preview(page)).toContainText("The boat turns.");
    await story.accept();
    await expect(scene(page, 13)).toContainText("The boat turns.");
    await expect(recovery(page)).toBeHidden();
    expect(story.writes.filter(({ path }) => path.endsWith("/retry"))).toHaveLength(1);
    expect(story.started()).toBe(1);
  });

  test("can still be tried again after the server limited the requests", async ({ page }) => {
    const story = await open(page);
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await story.fail({ code: "provider_request_timeout", message: "The provider did not answer in time." });
    await page.route("**/api/v1/generation-jobs/*/retry", (route) => route.fulfill({
      status: 429, headers: { "Retry-After": "30" }, contentType: "application/json", body: JSON.stringify({ code: "request_rate_limited", message: "Try again shortly." })
    }), { times: 1 });
    const again = recovery(page).getByRole("button", { name: "Try again", exact: true });
    await again.click();
    await expect(recovery(page)).toContainText("The server has received too many requests.Wait a minute, then try again.");
    await again.click();
    await story.write("The boat turns.");
    await story.accept();
    await expect(scene(page, 13)).toContainText("The boat turns.");
    expect(story.started()).toBe(1);
  });

  test.describe("before it began", () => {
    const text = "Row toward the third cross.";
    /** Sends the text while something goes wrong, then opens the story again. */
    async function sendAndReload(page: Page, story: Awaited<ReturnType<typeof open>>, says: string) {
      await expect(failure(page).getByRole("alert")).toContainText(says);
      await expect(draft(page)).toHaveValue(text);
      await expect(page.getByText("Draft saved on this device")).toBeVisible();
      await page.reload();
      await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
      expect(sent(story)).toHaveLength(1);
    }

    for (const [name, trouble, says] of [
      ["refused", refused, "The selected model cannot give the answer format"],
      ["lost on its way", "request_lost", "it is not known whether it began"],
      ["met by an error of the server", { status: 500, answer: { error: "Internal Server Error", message: "Unexpected.", correlationId: "fixture-500" } }, "it is not known whether it began"]
    ] as const) test(`waits in the composer after a reload when it was ${name}`, async ({ page }) => {
      const story = await open(page);
      await draft(page).fill(text);
      story.troubleNextStart(trouble);
      await draft(page).press("Enter");
      await sendAndReload(page, story, says);
      // Nothing was sent when the story was opened. The text waits for the player.
      await expect(draft(page)).toHaveValue(text);
      await expect(preview(page)).toBeHidden();
      expect(story.started()).toBe(0);
      await page.locator(webNextStory.submit).click();
      await expect(preview(page)).toBeVisible();
      expect([sent(story).length, story.started()]).toEqual([2, 1]);
      await story.write("The boat turns.");
      await story.accept();
      await expect(scene(page, 13)).toContainText("The boat turns.");
      await expect(draft(page)).toHaveValue("");
    });

    test("is followed when only the answer was lost", async ({ page }) => {
      const story = await open(page);
      await draft(page).fill(text);
      story.troubleNextStart("answer_lost");
      await draft(page).press("Enter");
      await expect(preview(page)).toBeVisible();
      await expect(failure(page)).toHaveCount(0);
      await page.reload();
      await expect(preview(page)).toBeVisible();
      await story.write("The boat turns.");
      await expect(preview(page)).toContainText("The boat turns.");
      await story.accept();
      await expect(scene(page, 13)).toContainText("The boat turns.");
      await expect(draft(page)).toHaveValue("");
      expect([sent(story).length, story.started()]).toEqual([1, 1]);
    });

    for (const again of ["a reload", "sending it again"] as const) test(`is found by ${again} when the connection was gone for longer`, async ({ page }) => {
      const story = await open(page);
      await draft(page).fill(text);
      story.troubleNextStart("answer_lost");
      const offline = (route: Route) => route.abort("failed");
      await page.route("**/sync-status", offline);
      await draft(page).press("Enter");
      await expect(failure(page).getByRole("alert")).toContainText("Send the turn again. It will not be written twice.");
      await expect(draft(page)).toHaveValue(text);
      await page.unroute("**/sync-status", offline);
      if (again === "a reload") await page.reload();
      else await page.locator(webNextStory.submit).click();
      await expect(preview(page)).toBeVisible();
      // A turn that fails now gives its text back all the same.
      await story.fail();
      await expect(recovery(page)).toBeVisible();
      await expect(draft(page)).toHaveValue(text);
      expect(story.started()).toBe(1);
    });

    test("offers the text of a rewrite again after a reload", async ({ page }) => {
      const story = await open(page);
      await page.locator(webNextStory.retry).click();
      const dialog = page.getByRole("dialog", { name: /Turn 12/u });
      await dialog.getByRole("textbox").fill("Ask about the letter first.");
      story.troubleNextStart("request_lost");
      await dialog.locator("[data-action='regenerate-turn']").click();
      await expect(dialog.getByRole("alert")).toContainText("it is not known whether it began");
      await page.reload();
      await expect(scene(page, 12)).toBeVisible();
      await expect(preview(page)).toBeHidden();
      await page.locator(webNextStory.retry).click();
      await expect(dialog.getByRole("textbox")).toHaveValue("Ask about the letter first.");
      expect([sent(story).length, story.started()]).toEqual([1, 0]);
    });
  });

  test("says in its own dialog why the latest turn was not written again", async ({ page }, info) => {
    const story = await open(page, { size: phone });
    await page.locator(webNextStory.retry).click();
    const dialog = page.getByRole("dialog", { name: /Turn 12/u });
    story.troubleNextStart(refused);
    await dialog.locator("[data-action='regenerate-turn']").click();
    await expect(dialog.getByRole("alert")).toContainText("The selected model cannot give the answer format");
    await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await expect(failure(page)).toHaveCount(1);
    await captureEvidence(page, { path: info.outputPath("retry-refused-phone.png") });
    await dialog.locator("[data-action='regenerate-turn']").click();
    await expect(dialog).toBeHidden();
    await expect(preview(page)).toBeVisible();
  });
});

test.describe("a turn that is written", () => {
  test("goes with Enter, is followed to its end, and opens at its beginning when it is done", async ({ page }, info) => {
    const story = await open(page);
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Shift+Enter");
    expect(sent(story)).toEqual([]);
    await draft(page).press("Enter");
    await expect(preview(page)).toBeVisible();
    await expect(page.locator("[data-composer-root]")).toBeHidden();
    expect(sent(story)[0]!.body).toMatchObject({ action: "Row toward the third cross." });

    const text = `${sceneText(13)}\n\n${sceneText(14)}`;
    for (let end = 200; end < text.length + 200; end += 200) await story.write(text.slice(0, end));
    await expect(preview(page)).toContainText("The boat has made up its mind");
    const end = preview(page).locator(".story-narration").last();
    await expect(end).toBeInViewport();
    await expect(page.getByRole("button", { name: "Follow live", exact: true })).toHaveCount(0);
    await captureEvidence(page, { path: info.outputPath("reader-writing.png") });

    await story.accept();
    await expect(scene(page, 13)).toBeVisible();
    await expect(preview(page)).toBeHidden();
    await expect(scene(page, 13).locator(".story-narration").first()).toBeInViewport();
    await expect(draft(page)).toHaveValue("");
    await expect(page.locator("[data-composer-root]")).toBeVisible();
    expect(story.errors).toEqual([]);
  });

  test("shows each picture beside its passage while the rest is still being written", async ({ page }, info) => {
    const story = await open(page, { writing: true, makesPictures: true });
    const paragraphs = sceneText(13).split("\n\n"), first = paragraphs.slice(0, 3).join("\n\n"), second = paragraphs.slice(3).join("\n\n");
    const passages = preview(page).locator(".story-passage");
    await story.write(first);
    const line = await passages.first().locator(".story-narration").first().boundingBox();
    // The column for pictures is there from the beginning, so the lines do not break anew when the first one comes.
    await expect(page.locator(".story-page")).toHaveAttribute("data-pictures", "beside");
    story.illustrate([first, 0]);
    await expect(passages.first().locator(".story-picture")).toContainText("Making the picture…");
    await story.write(`${first}\n\n${second.slice(0, 60)}`);
    story.illustrate([first, 1]);
    const picture = passages.first().locator("img");
    await expect(picture).toBeVisible();
    await expect(passages).toHaveCount(2);
    const [image, text] = [(await picture.boundingBox())!, (await passages.first().locator(".story-prose").boundingBox())!];
    expect(image.x).toBeGreaterThanOrEqual(text.x + text.width);
    expect(Math.abs(image.y - text.y)).toBeLessThan(20);
    expect((await passages.first().locator(".story-narration").first().boundingBox())!.width).toBe(line!.width);
    await captureEvidence(page, { path: info.outputPath("reader-writing-pictures.png") });

    // The finished turn has the picture at once, and the one of the last passage follows.
    await story.write(`${first}\n\n${second}`);
    await page.evaluate(() => {
      const seen = { without: 0 };
      new MutationObserver(() => {
        const turn = document.querySelector('[data-story-leaf][data-turn-number="13"]');
        if (turn && !turn.querySelector("img")) seen.without += 1;
      }).observe(document.body, { childList: true, subtree: true });
      Object.assign(window, { seen });
    });
    await story.accept();
    await expect(scene(page, 13).locator(".story-passage img")).toHaveCount(1);
    await expect(scene(page, 13).locator(".story-pictures-after")).toHaveCount(0);
    await expect(preview(page)).toBeHidden();
    expect(await page.evaluate(() => (window as unknown as { seen: { without: number } }).seen.without)).toBe(0);
    expect(story.errors).toEqual([]);
  });

  test("leaves a reader who scrolls back in peace, until they follow it again", async ({ page }) => {
    const story = await open(page, { writing: true });
    await story.write(`${sceneText(13)}\n\n${sceneText(14)}`);
    await expect(preview(page).locator(".story-narration").last()).toBeInViewport();
    await page.mouse.move(700, 450);
    await page.mouse.wheel(0, -900);
    const follow = page.getByRole("button", { name: "Follow live", exact: true });
    await expect(follow).toBeAttached();
    await expect.poll(async () => { const y = await page.evaluate(() => scrollY); await page.waitForTimeout(100); return y === await page.evaluate(() => scrollY); }).toBe(true);
    const place = await readingPlace(page);
    await story.write(`${sceneText(13)}\n\n${sceneText(14)}\n\n${sceneText(15)}`);
    await expect(preview(page)).toContainText("scene 15");
    expect(await readingPlace(page)).toEqual(place);

    await follow.click();
    await expect(preview(page).locator(".story-narration").last()).toBeInViewport();
    await expect(follow).toHaveCount(0);
  });

  test("adds to the text that is there, and shows markup as text", async ({ page }) => {
    const story = await open(page, { writing: true });
    await story.write("The lantern goes out. <img src=x onerror=\"window.broken = true\">");
    const line = preview(page).locator(".story-narration").first();
    await expect(line).toContainText("<img src=x");
    const element = await line.elementHandle();
    await story.write("The lantern goes out. <img src=x onerror=\"window.broken = true\"> Someone laughs.");
    await expect(line).toContainText("Someone laughs.");
    expect(await line.evaluate((current, before) => current === before, element)).toBe(true);
    expect(await page.evaluate(() => "broken" in window)).toBe(false);
  });

  test("is announced to a reader of an earlier turn, who stays there", async ({ page }) => {
    const story = await open(page, { writing: true });
    await go(page, "Previous");
    await expect(notice(page)).toContainText("Turn 13 is being written.");
    await story.write(sceneText(13));
    await story.accept();
    await expect(notice(page)).toContainText("Turn 13 is ready.");
    await expect(context(page)).toHaveText("Turn 12 of 13");
    await notice(page).getByRole("button", { name: "Read Turn 13", exact: true }).click();
    await expect(scene(page, 13)).toBeVisible();
    await expect(notice(page)).toBeHidden();
  });

  for (const [device, size] of [["desktop", desktop], ["phone", phone]] as const) {
    test(`has a page of its own on a ${device}, and its words stay where they are when it is done`, async ({ page }, info) => {
      const story = await open(page, { size });
      await draft(page).fill("Row toward the third cross.");
      await page.evaluate(() => {
        const old = document.querySelector('[data-story-leaf][data-turn-number="12"]')!.textContent!.trim().slice(0, 60);
        const seen = { together: 0, back: 0, places: [] as number[] };
        let began = false;
        const look = () => {
          const written = document.querySelector<HTMLElement>("[data-story-generation-preview]")!;
          const shows = document.querySelector<HTMLElement>("[data-story-leaf][data-turn-number='12']")?.offsetParent != null || document.querySelector("main")!.innerText.includes(old);
          began ||= !written.hidden;
          if (shows && !written.hidden) seen.together += 1;
          if (shows && began) seen.back += 1;
          const words = [...document.querySelectorAll<HTMLElement>(".story-narration")].find((item) => item.offsetParent && item.textContent!.includes("scene 13"));
          const place = words && Math.round(words.getBoundingClientRect().top);
          if (place !== undefined && place !== seen.places.at(-1)) seen.places.push(place);
          requestAnimationFrame(look);
        };
        Object.assign(window, { seen });
        look();
      });
      await draft(page).press("Enter");
      await expect(preview(page)).toBeVisible();
      await expect(scene(page, 12)).toHaveCount(0);
      await expect(context(page)).toHaveText("Turn 13 of 13");
      await expect(notice(page)).toBeHidden();
      await expect(bar(page).getByRole("button", { name: "Next", exact: true })).toBeDisabled();
      const beginning = await top(preview(page));
      expect(beginning).toBeGreaterThan(await bar(page).evaluate((element) => element.getBoundingClientRect().bottom) - 1);
      expect(beginning).toBeLessThan(size.height / 4);
      await story.write(sceneText(13).slice(0, 420));
      await expect(preview(page)).toContainText("You set the lantern down");
      expect(await top(preview(page))).toBe(beginning);
      await captureEvidence(page, { path: info.outputPath(`reader-new-turn-${device}.png`) });

      await story.accept();
      await expect(scene(page, 13)).toBeVisible();
      await expect(preview(page)).toBeHidden();
      await expect(page.locator("[data-story-leaf]")).toHaveCount(1);
      await expect(page.locator("[data-composer-root]")).toBeVisible();
      await captureEvidence(page, { path: info.outputPath(`reader-new-turn-done-${device}.png`) });
      const { together, back, places } = await page.evaluate(() => (window as unknown as { seen: { together: number; back: number; places: number[] } }).seen);
      expect([together, back]).toEqual([0, 0]);
      expect(Math.max(...places) - Math.min(...places)).toBeLessThanOrEqual(1);
      expect(story.errors).toEqual([]);
    });
  }

  test("can be left for the turn before it, and opened again, while it is written", async ({ page }) => {
    const story = await open(page, { writing: true });
    const text = `${sceneText(13)}\n\n${sceneText(14)}`;
    await story.write(text);
    await expect(context(page)).toHaveText("Turn 13 of 13");
    await go(page, "Previous");
    await expect(scene(page, 12).locator(".story-narration").first()).toBeInViewport();
    await expect(context(page)).toHaveText("Turn 12 of 13");
    await expect(preview(page)).toBeHidden();
    await expect(page.locator("[data-composer-root]")).toBeHidden();
    const place = await readingPlace(page);
    await story.write(`${text}\n\n${sceneText(15)}`);
    await expect(notice(page)).toContainText("Turn 13 is being written.");
    expect(await readingPlace(page)).toEqual(place);

    // It was followed when it was left, so it opens at its end.
    await go(page, "Next");
    await expect(preview(page).locator(".story-narration").last()).toBeInViewport();
    await expect(scene(page, 12)).toHaveCount(0);
    await go(page, "Previous");
    await go(page, "Latest");
    await expect(preview(page)).toContainText("scene 15");
    await expect(context(page)).toHaveText("Turn 13 of 13");
  });

  test("gives the page back to the last turn when it is cancelled", async ({ page }) => {
    const story = await open(page);
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await story.write(sceneText(13));
    await preview(page).getByRole("button", { name: "Cancel generation", exact: true }).click();
    await expect(preview(page)).toBeHidden();
    await expect(scene(page, 12)).toBeVisible();
    await expect(context(page)).toHaveText("Turn 12 of 12");
    await expect(draft(page)).toHaveValue("Row toward the third cross.");
    await expect(draft(page)).toBeInViewport();
    expect(story.errors).toEqual([]);
  });

  test("gives the page back to the last turn when it fails, and takes it again when it is retried after a reload", async ({ page }, info) => {
    const story = await open(page);
    const recovery = page.locator("[data-story-recovery]");
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await story.write(sceneText(13));
    await page.reload();
    await expect(context(page)).toHaveText("Turn 13 of 13");
    await expect(scene(page, 12)).toHaveCount(0);
    await story.write(`${sceneText(13)}\n\n${sceneText(14)}`);
    await expect(preview(page)).toContainText("scene 14");

    await story.fail();
    await expect(recovery).toBeInViewport();
    await expect(preview(page)).toContainText("Turn 13 was not finished");
    await expect(scene(page, 12)).toBeVisible();
    await expect(context(page)).toHaveText("Turn 12 of 12");
    await expect(draft(page)).toBeVisible();
    await captureEvidence(page, { path: info.outputPath("reader-new-turn-failed.png") });

    await page.reload();
    await expect(context(page)).toHaveText("Turn 12 of 12");
    // Whoever connects to the stream is told the state of the job first.
    await story.fail();
    await recovery.getByRole("button", { name: "Try again", exact: true }).click();
    await story.write(sceneText(13));
    await expect(preview(page)).toContainText("Writing Turn 13…");
    await expect(preview(page)).toContainText("scene 13");
    await expect(scene(page, 12)).toHaveCount(0);
    await expect(recovery).toBeHidden();
    await expect(context(page)).toHaveText("Turn 13 of 13");
    await story.accept();
    await expect(scene(page, 13)).toBeVisible();
    await expect(page.locator("[data-story-leaf]")).toHaveCount(1);
    expect(story.errors).toEqual([]);
  });

  test("gets a page of its own, or a place below the others, when continuous reading changes", async ({ page }) => {
    const story = await open(page, { settings: { continuousReading: true } });
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await story.write(sceneText(13));
    await expect(preview(page)).toContainText("scene 13");
    await expect(scene(page, 12)).toBeAttached();
    await expect(context(page)).toHaveText("Turn 12 of 12");

    // The first of the ten scenes is the one being read at the top of the page.
    await changeContinuousReading(page);
    await expect(preview(page)).toBeHidden();
    await expect(context(page)).toHaveText("Turn 3 of 13");
    await notice(page).getByRole("button", { name: "Go to the latest turn", exact: true }).click();
    await expect(page.locator("[data-story-leaf]")).toHaveCount(0);
    await expect(preview(page)).toContainText("scene 13");
    await expect(context(page)).toHaveText("Turn 13 of 13");
    await changeContinuousReading(page);
    await expect(scene(page, 12)).toBeAttached();
    await expect(preview(page)).toBeVisible();
    await expect(context(page)).toHaveText("Turn 12 of 12");
    await story.accept();
    await expect(scene(page, 13)).toBeVisible();
    await expect(scene(page, 12)).toBeAttached();
    expect(story.errors).toEqual([]);
  });

  test("goes to its own page with a reader who follows it when continuous reading is turned off", async ({ page }) => {
    // Everything fits into the window, so nobody has to leave the new turn to get to the menu.
    const story = await open(page, { size: { width: 1440, height: 1800 }, turnCount: 1, settings: { continuousReading: true } });
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await story.write("The boat turns.");
    await expect(preview(page)).toContainText("The boat turns.");
    await expect(scene(page, 1)).toBeVisible();
    await changeContinuousReading(page);
    await expect(scene(page, 1)).toHaveCount(0);
    await expect(preview(page)).toBeVisible();
    await expect(context(page)).toHaveText("Turn 2 of 2");
    expect(story.errors).toEqual([]);
  });

  test("gives the text back when it fails for good", async ({ page }) => {
    const story = await open(page);
    await draft(page).fill("Row toward the third cross.");
    await draft(page).press("Enter");
    await expect(preview(page)).toBeVisible();
    await story.fail();
    await expect(page.locator("[data-story-recovery]")).toContainText("This turn was not finished");
    await expect(draft(page)).toHaveValue("Row toward the third cross.");
    await page.locator("[data-story-recovery]").getByRole("button", { name: "Discard this attempt", exact: true }).click();
    await expect(page.locator("[data-story-recovery]")).toBeHidden();
    await expect(draft(page)).toHaveValue("Row toward the third cross.");
    await expect(scene(page, 12)).toBeVisible();

    // Another turn that is finished in the meantime does not take it away.
    await page.locator(webNextStory.retry).click();
    await page.locator("[data-action='regenerate-turn']").click();
    await expect(preview(page)).toBeVisible();
    await story.write("A different answer.");
    await story.accept();
    await expect(scene(page, 12)).toContainText("A different answer.");
    await expect(draft(page)).toHaveValue("Row toward the third cross.");
  });

  test("offers the text of a retry again when that did not work out", async ({ page }) => {
    const story = await open(page);
    const dialog = page.getByRole("dialog", { name: /Turn 12/u });
    await page.locator(webNextStory.retry).click();
    await dialog.getByRole("textbox").fill("Ask about the letter first.");
    await dialog.locator("[data-action='regenerate-turn']").click();
    await expect(preview(page)).toBeVisible();
    await story.fail();
    await page.locator("[data-story-recovery]").getByRole("button", { name: "Discard this attempt", exact: true }).click();
    await page.locator(webNextStory.retry).click();
    await expect(dialog.getByRole("textbox")).toHaveValue("Ask about the letter first.");
    await dialog.getByRole("textbox").fill("Say nothing.");
    await page.keyboard.press("Escape");
    const question = page.locator("dialog.confirm-action");
    await question.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(dialog.getByRole("textbox")).toHaveValue("Say nothing.");
  });

  for (const [continuousReading, pictures] of [[false, []], [false, [12]], [true, [11, 12]]] as const) {
    test(`takes the place of the old version while it is written again${continuousReading ? ", in continuous reading" : ""}${pictures.length ? ", with pictures" : ""}`, async ({ page }) => {
      const story = await open(page, { settings: { continuousReading }, pictures });
      if (pictures.length) await expect(page.locator('.story-page[data-pictures="beside"]')).toBeVisible();
      const old = (await scene(page, 12).locator(".story-narration").first().textContent())!;
      await page.locator(webNextStory.retry).click();
      await page.locator("[data-action='regenerate-turn']").click();
      await expect(preview(page)).toBeVisible();
      await expect(scene(page, 12)).toBeHidden();
      await expect(preview(page)).toBeInViewport();
      if (continuousReading) await expect(scene(page, 11)).toBeVisible();
      await story.write("A different answer.");
      await expect(preview(page)).toContainText("A different answer.");
      await expect(scene(page, 12)).toBeHidden();
      await expect(preview(page)).toHaveCSS("border-top-width", continuousReading ? "1px" : "0px");
      await captureEvidence(page, { path: test.info().outputPath("reader-rewriting.png") });

      // The page that is opened again meanwhile shows the same.
      await page.reload();
      await expect(preview(page)).toBeVisible();
      await story.write("A different answer, and more.");
      await expect(preview(page)).toContainText("A different answer, and more.");
      await expect(scene(page, 12)).toBeHidden();

      // It is still there, and comes back when the new one cannot be finished.
      await story.fail();
      await expect(page.locator("[data-story-recovery]")).toBeInViewport();
      await expect(scene(page, 12)).toBeVisible();
      await expect(scene(page, 12)).toContainText(old);
      await page.locator("[data-story-recovery]").getByRole("button", { name: "Discard this attempt", exact: true }).click();
      await expect(scene(page, 12)).toBeVisible();

      await page.locator(webNextStory.retry).click();
      await page.locator("[data-action='regenerate-turn']").click();
      await expect(scene(page, 12)).toBeHidden();
      await story.write("Yet another answer.");
      await story.accept();
      await expect(scene(page, 12)).toContainText("Yet another answer.");
      await expect(preview(page)).toBeHidden();
      await expect(page.locator('[data-story-leaf][data-turn-number="12"]')).toHaveCount(1);
    });
  }

  test("leaves the reader at an old turn while the latest one is written again", async ({ page }) => {
    const story = await open(page, { turnCount: 120 });
    await page.locator(webNextStory.retry).click();
    await page.locator("[data-action='regenerate-turn']").click();
    await expect(preview(page)).toBeVisible();
    await story.write("A different answer.");
    await openTurn(page, 17);
    await story.accept();
    await expect(notice(page)).toContainText("Turn 120 is ready.");
    await expect(context(page)).toHaveText("Turn 17 of 120");
    await expect(scene(page, 17)).toBeVisible();
  });

  test("can be written again with another text, while the input keeps its own", async ({ page }) => {
    const story = await open(page);
    await draft(page).fill("Something for later.");
    await page.locator(webNextStory.retry).click();
    const dialog = page.getByRole("dialog", { name: /Turn 12/u });
    await dialog.getByRole("textbox").fill("Ask about the letter first.");
    await captureEvidence(page, { path: test.info().outputPath("reader-retry.png") });
    await dialog.locator("[data-action='regenerate-turn']").click();
    await expect(dialog).toBeHidden();
    expect(sent(story)[0]).toMatchObject({ path: expect.stringMatching(/\/retry-latest$/u), body: { action: "Ask about the letter first." } });
    await story.write("A different answer.");
    await story.accept();
    await expect(scene(page, 12)).toContainText("A different answer.");
    await expect(context(page)).toHaveText("Turn 12 of 12");
    await expect(draft(page)).toHaveValue("Something for later.");
  });
});

test("Campaign Tools opens the dialogs on a phone without anything beside the screen", async ({ page }) => {
  await open(page, { size: phone });
  for (const [tool, name] of [["open-campaign-history", "Turn History & State"], ["edit-campaign-state", /Campaign State/u]] as const) {
    await chooseStoryTool(page, tool);
    const dialog = page.getByRole("dialog", { name, exact: typeof name === "string" });
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect([box.x >= 0, box.x + box.width <= phone.width], String(name)).toEqual([true, true]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
});
