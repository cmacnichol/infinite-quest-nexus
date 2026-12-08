import { expect } from "@playwright/test";
import { openStoryPage } from "./helpers/campaign-characters-fixture.js";
import { photoJourneys } from "./helpers/photo-journeys.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;

photoJourneys({
  name: "story", load: openStoryPage, characters: (page) => page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true }),
  async openWorldCharacter(page, worldId) {
    if (page.url() === "about:blank") { await page.goto(`${origin}/nexus/index.html#world-library`); await page.locator(`[data-world-id="${worldId}"]`).first().click(); }
    await page.locator("#editWorldDraft").click(); await page.locator('[data-world-author-step="character"]').click();
    await page.getByRole("button", { name: "Edit Ilyra", exact: true }).click(); await expect(page.locator("#worldCharacterEditor .character-photo")).toBeVisible();
    return page.locator("#worldCharacterEditor");
  },
  async saveWorld(page, role) {
    await page.locator("#characterRole").fill(role);
    await page.locator("#saveCharacter").click(); await expect(page.locator("#worldCharacterEditor")).toBeHidden(); await page.locator("#saveWorldDraft").click(); await expect(page.locator("#worldAuthorDialog")).toBeHidden();
  },
  worldRow: (page) => page.locator('#playableCharacterRoster [data-character-id="ilyra"]')
});
