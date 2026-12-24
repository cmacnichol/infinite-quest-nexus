import { expect, test, type Route, type Page } from "@playwright/test";
import { installStoryApi } from "../fixtures/quiet-leaf-api.js";
import { storyMemorySettingsUpdateSchema } from "../../packages/contracts/src/story-memory-policy.js";
import { captureEvidence } from "./helpers/evidence.js";
import { chooseOption, chosenValue, tick } from "./helpers/controls.js";
import { chooseStoryTool, webNextStory } from "./helpers/web-next-story.js";

type MemoryLevel = "off" | "standard" | "enhanced" | "max";

const draftField = (page: Page) => page.locator(webNextStory.draft);
const level = (page: Page) => page.getByRole("combobox", { name: "Memory level", exact: true });
const review = (page: Page) => page.getByRole("checkbox", { name: /^Check continuity/u });
const saveMemory = (page: Page) => page.getByRole("button", { name: "Save campaign memory", exact: true });
const LEVELS: readonly MemoryLevel[] = ["off", "standard", "enhanced", "max"];

test.use({ baseURL: process.env.STORY_MEMORY_TEST_BASE_URL ?? `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });

test("the memory is set on the campaign page, and the way back leads to the story with its draft", async ({ page }, testInfo) => {
  const api = await installStoryApi(page);
  let saved: { level: MemoryLevel; continuityReviewEnabled: boolean } = { level: "enhanced", continuityReviewEnabled: false };
  const writes: typeof saved[] = [];
  await page.route(`**/api/v1/campaigns/${api.campaignId}/story-memory`, async (route: Route) => {
    if (route.request().method() === "PUT") {
      saved = storyMemorySettingsUpdateSchema.parse(route.request().postDataJSON());
      writes.push(saved);
    }
    await route.fulfill({ json: { level: saved.level, reviewMode: saved.continuityReviewEnabled ? "enforce" : "off", availableLevels: LEVELS } });
  });
  await page.route("**/api/v1/providers", route => route.fulfill({ json: { providers: [] } }));

  await page.goto(`/app/story/${api.campaignId}`);
  await draftField(page).fill("Keep this unsent draft.");
  await expect(page.getByText("Draft saved")).toBeVisible();
  await chooseStoryTool(page, "open-campaign-settings");
  await expect(page).toHaveURL(new RegExp(`/app/campaigns/${api.campaignId}/story\\?returnTo=`, "u"));
  await expect.poll(() => chosenValue(level(page))).toBe("enhanced");
  await expect(review(page)).toBeDisabled();
  await chooseOption(level(page), "max");
  await tick(review(page), true);
  await saveMemory(page).click();
  await expect(page.getByText("Campaign memory saved.", { exact: true })).toBeVisible();
  await expect(page.getByText("Each new draft is checked before it is accepted. That adds a model request and may pause a turn for your decision.")).toBeVisible();
  expect(writes).toEqual([{ level: "max", continuityReviewEnabled: true }]);
  await captureEvidence(page, { path: testInfo.outputPath("story-memory-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await captureEvidence(page, { path: testInfo.outputPath("story-memory-mobile.png"), fullPage: true });

  await page.reload();
  await expect(review(page)).toBeChecked();
  await chooseOption(level(page), "standard");
  await expect(review(page)).not.toBeChecked();
  await saveMemory(page).click();
  await expect.poll(() => writes.at(-1)).toEqual({ level: "standard", continuityReviewEnabled: false });
  await page.getByRole("link", { name: "Return to story", exact: true }).click();
  await expect(draftField(page)).toHaveValue("Keep this unsent draft.");
});

test("a memory setting that cannot be read leaves the other settings usable, and can be tried again", async ({ page }) => {
  const api = await installStoryApi(page);
  let fail = true;
  await page.route(`**/api/v1/campaigns/${api.campaignId}/story-memory`, route => fail
    ? route.fulfill({ status: 503, json: { error: "Unavailable" } }) : route.fulfill({ json: { level: "max", reviewMode: "off", availableLevels: LEVELS } }));
  await page.route("**/api/v1/providers", route => route.fulfill({ json: { providers: [] } }));
  await page.goto(`/app/campaigns/${api.campaignId}/story`);
  await expect(page.getByRole("combobox", { name: "Response length", exact: true })).toBeVisible();
  const again = page.locator("#memory").getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible();
  fail = false;
  await again.click();
  await expect.poll(() => chosenValue(level(page))).toBe("max");
});

test("a memory setting that could not be saved stays chosen and can be saved again", async ({ page }) => {
  const api = await installStoryApi(page);
  let failSave = true;
  await page.route(`**/api/v1/campaigns/${api.campaignId}/story-memory`, async route => {
    const save = route.request().method() === "PUT";
    if (save && failSave) return route.fulfill({ status: 503, json: { message: "The memory is away." } });
    return route.fulfill({ json: { level: save ? "enhanced" : "max", reviewMode: save ? "off" : "enforce", availableLevels: LEVELS } });
  });
  await page.route("**/api/v1/providers", route => route.fulfill({ json: { providers: [] } }));
  await page.goto(`/app/campaigns/${api.campaignId}/story`);
  await expect(review(page)).toBeChecked();
  await chooseOption(level(page), "enhanced");
  await saveMemory(page).click();
  const status = page.locator("#memory").getByRole("status");
  await expect(status).toHaveText(/could not be|away|unavailable|failed/iu);
  await expect.poll(() => chosenValue(level(page))).toBe("enhanced");
  failSave = false;
  await saveMemory(page).click();
  await expect(status).toHaveText("Campaign memory saved.");
  await expect(saveMemory(page)).toBeDisabled();
});
