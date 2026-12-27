import { expect, test, type Page } from "@playwright/test";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });

const nav = (page: Page) => page.getByRole("navigation", { name: "Primary navigation" });
const open = async (page: Page, theme: "light" | "dark", address = "/app/campaigns") => {
  await page.emulateMedia({ colorScheme: theme });
  await installLegacyUiFixture(page, legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 }));
  await page.goto(address);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(nav(page)).toBeVisible();
};

for (const theme of ["light", "dark"] as const) {
  test(`the ${theme} navigation has no scrollbar where its links fit, and scrolls where they do not`, async ({ page }) => {
    await open(page, theme);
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
      await open(page, theme, address);
      await expect(page).toHaveTitle(`${title} · Infinite Quest Nexus`);
      expect(await page.evaluate(() => (window as unknown as { titles: string[] }).titles)).toEqual(["Infinite Quest Nexus", `${title} · Infinite Quest Nexus`]);
    }
  });

  test(`the ${theme} provider form says why it removed a typed API key, and never sends the key to the new address`, async ({ page }) => {
    const sent: string[] = [];
    await open(page, theme, "/app/settings?section=providers");
    page.on("request", (request) => { if (request.method() !== "GET") sent.push(request.postData() ?? ""); });
    await page.locator("#newProviderButton").click();
    const key = page.locator("#providerApiKey input"), address = page.locator("#providerBaseUrl input"), notice = page.locator("#providerApiKeyNotice");
    // Nothing is typed yet, so there is nothing to explain.
    await address.fill("https://first.invalid/v1");
    await expect(notice).toBeHidden();
    await key.fill("made-up-key-for-the-first-server");
    await address.press("End");
    await address.pressSequentially("/more");
    await expect(key).toHaveValue("");
    await expect(notice).toHaveText("The API key was removed because the provider changed. A key goes only to the provider that you entered it for. Enter the key for this one.");
    const [below, above] = [await notice.boundingBox(), await key.boundingBox()];
    expect(below!.y - (above!.y + above!.height)).toBeLessThan(24);
    await page.locator("#providerDefaultModel").click();
    await expect.poll(() => sent.length).toBeGreaterThan(0);
    expect(sent.join("\n")).toContain("https://first.invalid/v1/more");
    expect(sent.join("\n")).not.toContain("made-up-key-for-the-first-server");
    await page.keyboard.press("Escape");
    await key.fill("made-up-key-for-the-second-server");
    await expect(notice).toBeHidden();
  });
}
