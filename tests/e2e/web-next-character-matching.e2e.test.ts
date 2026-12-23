import { expect, type Page } from "@playwright/test";
import { campaignId } from "./helpers/campaign-characters-fixture.js";
import { characterMatchingJourneys } from "./helpers/character-matching-journeys.js";
import { webNextStory } from "./helpers/web-next-story.js";

/** Matching and review in web-next: the story view's Characters panel and Settings › Campaign. */
const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;

async function load(page: Page) {
  await page.goto(`${origin}/app/story/${campaignId}`);
  await expect(page.locator(webNextStory.characters)).toBeEnabled();
}

characterMatchingJourneys({
  name: "web-next", origin, themes: ["light", "dark"], ownSettings: true,
  load,
  characters: page => page.locator(webNextStory.characters),
  async toSettings(page) { await page.goto(`${origin}/app/settings?${new URLSearchParams({ section: "campaign", campaignId })}#characters`); },
  fromSettings: load
});
