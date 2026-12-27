import { expect, test, type Page } from "@playwright/test";
import { captureEvidence } from "./helpers/evidence.js";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { webNextStory } from "./helpers/web-next-story.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });
const evidence = "test-results/review-assets/web-next-home-and-settings";
const figures = { worlds: { available: 2, published: 2, total: 2 }, campaigns: { open: 3, archived: 1, total: 4 }, turns: { accepted: 1284 }, providerCosts: { hasReportedCosts: true, totals: [{ currency: "USD", amount: "14.2071" }] } };

async function open(page: Page, options: Parameters<typeof legacyUiFixture>[0] = { turnCount: 3, worldCount: 2, campaignCount: 3 }) {
  const fixture = legacyUiFixture(options), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  for (const world of fixture.worlds) Object.assign(world, { status: "active", latestVersionNumber: 1 });
  await installLegacyUiFixture(page, fixture);
  await page.route("**/api/v1/dashboard/stats", route => route.fulfill({ json: figures }));
  return { fixture, errors };
}
const next = (page: Page) => page.locator(".home-story");
const recent = (page: Page) => page.locator(".home-recent li");

for (const width of [1280, 390]) test(`Home continues the story that was read last on this device, at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const { fixture, errors } = await open(page), [first, second] = fixture.campaigns as unknown as { id: string; title: string; updatedAt: string }[];
  // The other campaign is the newer one, until the first is read.
  second!.updatedAt = "2099-01-01T00:00:00.000Z";
  await page.goto("/app/");
  await expect(page.getByRole("heading", { level: 1, name: "Home", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Home", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(next(page).getByRole("heading")).toHaveText(second!.title);
  await expect(recent(page)).toHaveCount(2);

  await recent(page).getByRole("link", { name: first!.title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/app/story/${first!.id}`, "u"));
  await expect(page.locator(webNextStory.draft)).toBeVisible();
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(next(page).getByRole("heading")).toHaveText(first!.title);
  await expect(recent(page).getByRole("link", { name: second!.title, exact: true })).toBeVisible();
  await expect(page.locator(".home-figures")).toContainText("1,284");
  await expect(page.locator(".home-figures")).toContainText("1 archived");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await captureEvidence(page, { path: `${evidence}/home-${width}.png`, fullPage: true });

  await expect(next(page).getByRole("link", { name: "Campaign settings" })).toHaveAttribute("href", `/app/campaigns/${first!.id}/story`);
  await next(page).getByRole("link", { name: "Continue your story" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/app/story/${first!.id}`, "u"));
  expect(errors).toEqual([]);
});

test("Home starts a new campaign, and a part that cannot be loaded leaves the others usable", async ({ page }) => {
  await open(page);
  let away = true;
  await page.route("**/api/v1/dashboard/stats", route => away ? route.fulfill({ status: 503, json: { message: "The figures are away." } }) : route.fulfill({ json: figures }));
  await page.goto("/app/");
  await expect(next(page).getByRole("link", { name: "Continue your story" })).toBeVisible();
  await expect(page.getByText("The figures are away.")).toBeVisible();
  away = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(".home-figures")).toContainText("1,284");
  const start = page.getByRole("button", { name: "New campaign" });
  await start.click();
  await expect(page.getByRole("dialog", { name: "New campaign" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(start).toBeFocused();
});

test("Home shows a new player where to begin", async ({ page }) => {
  await open(page, { turnCount: 0, worldCount: 0, campaignCount: 0 });
  await page.goto("/app/");
  await expect(next(page).getByRole("heading")).toHaveText("Start your first story");
  await next(page).getByRole("button", { name: "New campaign" }).click();
  await expect(next(page).getByRole("status")).toContainText("A campaign needs a published world, and there is none yet.");
  await next(page).getByRole("link", { name: "Open worlds" }).first().click();
  await expect(page).toHaveURL(/\/app\/worlds$/u);
});

for (const width of [1280, 390]) test(`Home says that a story text provider is missing, at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await open(page, { turnCount: 0, worldCount: 0, campaignCount: 0 });
  await page.route("**/api/v1/providers", route => route.fulfill({ json: { providers: [] } }));
  await page.goto("/app/");
  const setup = page.locator(".home-setup");
  await expect(setup).toContainText("No story text provider is set up yet.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await captureEvidence(page, { path: `${evidence}/home-no-provider-${width}.png`, fullPage: true });
  await setup.getByRole("link", { name: "Set up a story text provider" }).click();
  await expect(page).toHaveURL(/\/app\/settings\?section=providers$/u);
  await expect(page.getByRole("heading", { name: "Providers", exact: true })).toBeVisible();
});
