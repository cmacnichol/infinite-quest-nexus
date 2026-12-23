import { expect } from "@playwright/test";
import { campaignId } from "./helpers/campaign-characters-fixture.js";
import { fleshOutJourneys } from "./helpers/flesh-out-journeys.js";
import { webNextStory } from "./helpers/web-next-story.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;

fleshOutJourneys({
  name: "web-next", characters: page => page.locator(webNextStory.characters),
  async load(page) { await page.goto(`${origin}/app/story/${campaignId}`); await expect(page.locator(webNextStory.characters)).toBeEnabled(); }
});
