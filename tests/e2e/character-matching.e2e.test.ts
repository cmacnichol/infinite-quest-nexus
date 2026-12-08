import { openNexusCampaign, openStoryPage } from "./helpers/campaign-characters-fixture.js";
import { characterMatchingJourneys } from "./helpers/character-matching-journeys.js";

/** Matching and review in apps/web: the Nexus campaign editor, and the Story page, whose campaign settings are in Nexus. */
const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;

characterMatchingJourneys({
  name: "nexus", origin, themes: [null], ownSettings: true,
  load: openNexusCampaign,
  characters: page => page.locator("#editCampaignCharacter"),
  async toSettings(page, dialog) {
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator("#campaignTabStory").click();
  },
  fromSettings: page => page.locator("#campaignTabOverview").click()
});

characterMatchingJourneys({
  name: "story", origin, themes: [null], ownSettings: false,
  load: openStoryPage,
  characters: page => page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true }),
  async toSettings(page) { await openNexusCampaign(page); await page.locator("#campaignTabStory").click(); },
  fromSettings: openStoryPage
});
