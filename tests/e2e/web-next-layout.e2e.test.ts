import { expect, test, type Page } from "@playwright/test";
import { installStoryApi } from "../fixtures/quiet-leaf-api.js";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { webNextStory } from "./helpers/web-next-story.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });

const pages = [
  {
    name: "world creation", main: "main",
    open: async (page: Page) => {
      await installLegacyUiFixture(page, legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 }));
      await page.goto("/app/worlds/new");
      await expect(page.locator('[name="creationMethod"]').first()).toBeAttached();
      await page.locator('wa-radio-group[name="creationMethod"] wa-radio[value="ai"]').click();
    }
  },
  {
    name: "world editor", main: "main",
    open: async (page: Page) => {
      const fixture = legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 });
      await installLegacyUiFixture(page, fixture);
      await page.goto(`/app/worlds/${fixture.worldId}`);
      await expect(page.locator(".editor-section-index wa-button").first()).toBeVisible();
    }
  },
  {
    name: "Story", main: 'main[data-page="story-player"]',
    open: async (page: Page) => {
      const api = await installStoryApi(page);
      await page.goto(`/app/story/${api.campaignId}`);
      await expect(page.locator(webNextStory.draft)).toBeVisible();
    }
  }
];

/** Targets a reader cannot hit reliably. */
function smallTargets(page: Page, main: string) {
  return page.locator(main).evaluate(root => [...root.querySelectorAll<HTMLElement>("button, select, textarea, summary, input:not([type=hidden]), wa-button, wa-input, wa-textarea, wa-select, wa-checkbox, wa-radio")].flatMap(element => {
    const target = element.matches("input[type=checkbox], input[type=radio]") ? element.closest("label") ?? element : element;
    const box = target.getBoundingClientRect();
    if (!element.checkVisibility({ visibilityProperty: true }) || box.width <= 1 || box.height <= 1) return [];
    return box.width >= 43.5 && box.height >= 43.5 ? [] : [`${element.outerHTML.slice(0, 100)} is ${Math.round(box.width)}x${Math.round(box.height)}`];
  }));
}

for (const target of pages) {
  for (const width of [1280, 720, 390]) {
    test(`${target.name} fits ${width}px with touch-sized controls`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await target.open(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      expect(await smallTargets(page, target.main)).toEqual([]);
    });
  }

  test(`${target.name} shows keyboard focus and stops motion on request`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await target.open(page);
    const moving = await page.locator(target.main).evaluate(root => [...root.querySelectorAll("*")].filter(element => {
      const style = getComputedStyle(element);
      const longest = Math.max(...[style.transitionDuration, style.animationName === "none" ? "0s" : style.animationDuration].flatMap(value => value.split(",").map(parseFloat)));
      return longest > 0.01;
    }).map(element => element.outerHTML.slice(0, 100)));
    expect(moving).toEqual([]);

    const unmarked: string[] = [];
    await page.locator(target.main).locator("button:visible:enabled, a:visible").first().focus();
    for (let step = 0; step < 12; step += 1) {
      await page.keyboard.press("Tab");
      unmarked.push(...await page.evaluate(async () => {
        // Reduced motion shortens transitions to a fraction of a frame; let that frame pass.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const host = document.activeElement as HTMLElement | null;
        // A Web Awesome control has the focus inside itself, and may mark any part around it.
        const element = host?.shadowRoot?.activeElement as HTMLElement | null ?? host;
        if (!element?.matches(":focus-visible") || element === document.body) return [];
        const around: Array<Element | null> = [element.closest("label"), host, ...host === element ? host.shadowRoot?.querySelectorAll("[part]") ?? [] : []];
        for (let part = element.parentElement; part && host?.shadowRoot; part = part.parentElement) around.push(part);
        const marked = [element, ...around].some(candidate => {
          if (!candidate) return false;
          const style = getComputedStyle(candidate);
          return (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none";
        });
        return marked ? [] : [host!.outerHTML.slice(0, 100)];
      }));
    }
    expect(unmarked).toEqual([]);
  });
}

const nav = (page: Page) => page.getByRole("navigation", { name: "Primary navigation" });
const openInTheme = async (page: Page, theme: "light" | "dark", address = "/app/campaigns") => {
  await page.emulateMedia({ colorScheme: theme });
  await installLegacyUiFixture(page, legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 }));
  await page.goto(address);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(nav(page)).toBeVisible();
};

for (const theme of ["light", "dark"] as const) {
  test(`the ${theme} navigation has no scrollbar where its links fit, and scrolls where they do not`, async ({ page }) => {
    await openInTheme(page, theme);
    for (const width of [1480, 1280, 1081, 1080, 1024, 820, 720, 681, 680, 560, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const row = await nav(page).evaluate((element: HTMLElement) => ({
        down: element.scrollHeight - element.clientHeight, across: element.scrollWidth - element.clientWidth,
        // A scrollbar takes room between the border and the content.
        bars: [element.offsetWidth - element.clientWidth, element.offsetHeight - element.clientHeight - Number.parseFloat(getComputedStyle(element).borderTopWidth)]
      }));
      expect.soft({ width, ...row }).toEqual({ width, down: width > 1080 ? expect.any(Number) : 0, across: 0, bars: [0, 0] });
      if (width > 1080) expect.soft(await nav(page).evaluate((element) => getComputedStyle(element).overflowY)).toBe("visible");
    }
    // Large text on a narrow page: the links do not fit any more.
    await page.setViewportSize({ width: 700, height: 800 });
    await page.addStyleTag({ content: ".app-shell .site-nav a { padding-inline: 60px; flex: none; }" });
    const moved = await nav(page).evaluate((element) => { element.scrollLeft = 10_000; element.scrollTop = 10; return { across: element.scrollLeft > 0, down: element.scrollTop }; });
    expect(moved).toEqual({ across: true, down: 0 });
    await nav(page).getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/app\/settings/u);
  });

  test(`a ${theme} page has its own title or the product name from the first moment`, async ({ page }) => {
    await page.addInitScript(() => {
      const titles: string[] = (window as unknown as { titles: string[] }).titles = [];
      new MutationObserver(() => { if (document.title && titles.at(-1) !== document.title) titles.push(document.title); }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    for (const [address, title] of [["/app/", "Home"], ["/app/campaigns", "Campaigns"], ["/app/worlds", "World Library"], ["/app/settings", "Settings"], ["/app/story", "Story"]] as const) {
      await openInTheme(page, theme, address);
      await expect(page).toHaveTitle(`${title} · Infinite Quest Nexus`);
      expect(await page.evaluate(() => (window as unknown as { titles: string[] }).titles)).toEqual(["Infinite Quest Nexus", `${title} · Infinite Quest Nexus`]);
    }
  });
}
