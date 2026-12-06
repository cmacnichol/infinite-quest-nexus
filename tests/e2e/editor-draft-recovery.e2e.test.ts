import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";

/**
 * Draft recovery on the Starting Character's page in the Characters workspace, reached from the Story view's
 * Characters button and from the Nexus Overview's Characters button. The fixture's server has Cast editing off,
 * so the workspace opens straight onto the Starting Character's page.
 */
const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}`;
const LOCK = "Finish or resolve the current generation before editing characters.";
for (const surface of ["Story", "campaign"] as const) {
  async function setup(page: Page, conflict = true) {
    const fixture = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
    await installLegacyUiFixture(page, fixture);
    // Cast editing off: the workspace opens straight onto the Starting Character page on both surfaces.
    await page.route("**/api/v1/meta", route => route.fulfill({ json: { application: { name: "Infinite Quest Nexus", version: "fixture", commit: null, builtAt: null }, capabilities: { castEditing: false, systemArchive: false } } }));
    let recovery = false;
    await page.route(`**/api/v1/campaigns/${fixture.campaignId}/sync-status`, route => route.fulfill({ json: {
      ...fixture.syncStatus, pendingGeneration: null,
      generationRecovery: recovery ? {
        id: "55555555-5555-4555-8555-555555555555", status: "recoverable", expectedTurnNumber: 2,
        operationKind: "append", replacementTurnId: null, attempts: 1, errorCode: null, errorMessage: null, resultTurnId: null
      } : null
    } }));
    let latest = { name: "The Observer", profile: characterProfileSchema.parse({ story: { role: "Scout" } }), revision: 3 };
    let writes = 0;
    await page.route(`**/api/v1/campaigns/${fixture.campaignId}/character-profile`, route => {
      if (route.request().method() === "GET") return route.fulfill({ json: { ...latest, campaignId: fixture.campaignId, characterId: "fixture-observer", storedProfile: { name: latest.name, profile: latest.profile }, inheritedFromSnapshot: false, legacyCharacterText: "", rpgStats: [], defaultTriggers: [] } });
      writes++;
      const body = route.request().postDataJSON();
      if (conflict && writes === 1) {
        latest = { name: "Concurrent name", profile: characterProfileSchema.parse({ story: { role: "Guide" } }), revision: 4 };
        return route.fulfill({ status: 409, json: { error: "Conflict", message: "Revision changed", code: "state_revision_changed", details: { code: "state_revision_changed" }, correlationId: "fixture-revision" } });
      }
      latest = { name: body.name, profile: body.profile, revision: latest.revision + 1 };
      return route.fulfill({ json: { ...latest, campaignId: fixture.campaignId } });
    });
    const isStory = surface === "Story";
    if (isStory) {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route(`**/story/${fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
      await page.goto(`${origin}/story/${fixture.campaignId}`);
      await expect(page.locator("#storySyncStatus")).toHaveText("Story synced");
      // Story reads Cast editing from /meta; the version label shows once it has answered.
      await expect(page.locator("#storyNexusVersion")).toHaveText("Nexus vfixture");
    } else {
      await page.goto(`${origin}/nexus/index.html#campaigns`);
      await page.locator(`#campaignList [data-campaign-id="${fixture.campaignId}"]`).click();
      await expect(page.locator("#campaignTitle")).toHaveValue("Fixture Campaign 1");
    }
    const opener = page.locator(isStory ? "#btnOpenCast" : "#editCampaignCharacter");
    await expect(opener).toHaveText("Characters");
    await opener.click();
    const dialog = page.locator("#campaignCastDialog");
    await expect(dialog.locator(".character-page h1")).toHaveText("The Observer");
    const story = dialog.locator('.character-page-section[data-section="Identity"]');
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    const role = story.getByLabel("Role", { exact: true });
    await expect(role).toHaveValue("Scout");
    const save = story.getByRole("button", { name: "Save", exact: true });
    return { dialog, story, role, save, opener, setRecovery(value: boolean) { recovery = value; }, get writes() { return writes; } };
  }

  test(`${surface} keeps a conflicting draft, compares the latest and discards to it`, async ({ page }) => {
    const editor = await setup(page);
    await editor.role.fill("Archivist");
    await editor.save.click();
    await expect(editor.story.getByRole("alert")).toContainText("This character changed. Your edit is kept; compare the latest before saving.");
    await expect(editor.role).toHaveValue("Archivist");
    await editor.story.getByRole("button", { name: "Compare latest" }).click();
    await expect(editor.story).toContainText("Latest: Guide");
    await expect(editor.role).toHaveValue("Archivist");
    await editor.story.getByRole("button", { name: "Cancel", exact: true }).click();
    await editor.story.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expect(editor.role).toHaveCount(0);
    await expect(editor.story).toContainText("Guide");
    await expect(editor.dialog.locator(".character-page h1")).toHaveText("Concurrent name");
    await editor.dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(editor.dialog).toBeHidden();
    await expect(editor.opener).toBeFocused();
    expect(editor.writes).toBe(1);
  });

  test(`${surface} keeps and discards a dirty draft through the close prompt`, async ({ page }) => {
    const editor = await setup(page);
    await editor.role.fill("Archivist");
    await page.keyboard.press("Escape");
    const keep = editor.story.getByRole("button", { name: "Keep editing" });
    await expect(keep).toBeFocused();
    await expect(editor.story.getByRole("button", { name: "Discard changes" })).toBeVisible();
    await keep.click();
    await expect(editor.role).toHaveValue("Archivist");
    await expect(editor.dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await editor.story.getByRole("button", { name: "Discard changes" }).click();
    await expect(editor.dialog).toBeHidden();
    await expect(editor.opener).toBeFocused();
    expect(editor.writes).toBe(0);
  });

  test(`${surface} saves the section, then closes and restores focus`, async ({ page }) => {
    const editor = await setup(page, false);
    await editor.role.fill("Archivist");
    await editor.save.click();
    await expect(editor.story.getByRole("status")).toContainText("Saved Role.");
    expect(editor.writes).toBe(1);
    await page.keyboard.press("Escape");
    await expect(editor.dialog).toBeHidden();
    await expect(editor.opener).toBeFocused();
  });

  test(`${surface} saves an existing profile with a name and no story guidance`, async ({ page }) => {
    const editor = await setup(page, false);
    await editor.role.fill("");
    await editor.save.click();
    await expect(editor.story.getByRole("status")).toContainText("Saved Role.");
    expect(editor.writes).toBe(1);
  });

  test(`${surface} preserves a dirty draft while generation recovery blocks saving`, async ({ page }) => {
    const editor = await setup(page, false);
    await editor.role.fill("Archivist");
    editor.setRecovery(true);
    // Story notices the lock on its own poll; either way Save re-reads it and refuses.
    await editor.save.evaluate((button: HTMLButtonElement) => button.click());
    const lock = editor.dialog.locator(".character-page-lock");
    await expect(lock).toContainText(LOCK, { timeout: 10000 });
    await expect(editor.save).toBeDisabled();
    await expect(editor.role).toHaveValue("Archivist");
    expect(editor.writes).toBe(0);
    editor.setRecovery(false);
    await lock.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(editor.save).toBeEnabled({ timeout: 10000 });
    await expect(editor.role).toHaveValue("Archivist");
    await editor.save.click();
    await expect(editor.story.getByRole("status")).toContainText("Saved Role.");
    expect(editor.writes).toBe(1);
  });
}
