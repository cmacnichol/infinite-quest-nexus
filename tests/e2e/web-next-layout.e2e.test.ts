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
