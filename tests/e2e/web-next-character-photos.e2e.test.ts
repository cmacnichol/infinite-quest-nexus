import { expect, test } from "@playwright/test";
import { mockAuthoringSession } from "./helpers/authoring-session.js";
import { campaignId } from "./helpers/campaign-characters-fixture.js";
import { photoJourneys } from "./helpers/photo-journeys.js";
import { webNextStory } from "./helpers/web-next-story.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
test.beforeEach(mockAuthoringSession);

photoJourneys({
  name: "web-next", characters: (page) => page.locator(webNextStory.characters),
  async load(page) { await page.goto(`${origin}/app/story/${campaignId}`); await expect(page.locator(webNextStory.characters)).toBeEnabled(); },
  async openWorldCharacter(page, worldId) {
    if (page.url() === "about:blank") { await page.goto(`${origin}/app/worlds/${worldId}`); await page.locator('[data-section-target="characters"]').click(); }
    await expect(page.locator("[data-record-detail] .character-photo")).toBeVisible();
    return page.locator("[data-record-detail]");
  },
  async saveWorld(page, role) {
    await page.locator("[data-advanced-disclosure] summary").click();
    const json = page.locator("[data-advanced-json] textarea"), value = JSON.parse(await json.inputValue()); value.profile.story.role = role;
    await json.fill(JSON.stringify(value)); await page.getByRole("button", { name: "Apply JSON", exact: true }).click(); await page.getByRole("button", { name: /^Save/u }).first().click();
    await expect(page.getByText("Draft saved.")).toBeAttached(); await page.locator('[data-section-target="characters"]').click();
  },
  worldRow: (page) => page.locator("[data-collection-row]").first()
});
