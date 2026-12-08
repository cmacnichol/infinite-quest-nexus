import { expect, test } from "@playwright/test";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { captureEvidence } from "./helpers/evidence.js";
import { phoneNightly } from "../helpers/test-scope.js";

/** The Nexus Overview's Characters button opens the Starting Character's page (Cast editing is off in this fixture). */
const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}`;
for (const width of [1440, 390]) test(`Starting Character page keeps section edits and guards an unsaved section at ${width}px`, phoneNightly(width), async ({ page }, info) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const fixture = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
  const api = await installLegacyUiFixture(page, fixture);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/nexus/index.html#campaigns`);
  await expect(page).toHaveTitle(/Nexus/);
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  await page.locator(`#campaignList [data-campaign-id="${fixture.campaignId}"]`).click();
  const opener = page.locator("#editCampaignCharacter");
  await expect(opener).toHaveText("Characters");
  await opener.click();
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog.locator(".character-page h1")).toHaveText("The Observer");
  await expect(dialog).toContainText("Character editing for other Cast members is turned off for this installation.");
  await expect(dialog).not.toContainText(/main character/iu);
  const section = (name: string) => dialog.locator(`.character-page-section[data-section="${name}"]`);
  const puts = () => api.writes.filter(write => write.method === "PUT" && write.path.endsWith("/character-profile"));

  const appearance = section("Appearance");
  await appearance.getByRole("button", { name: "Edit", exact: true }).click();
  const eyes = appearance.getByLabel("Eyes", { exact: true });
  await eyes.fill("Silver eyes");
  await page.keyboard.press("Escape");
  const keep = appearance.getByRole("button", { name: "Keep editing", exact: true });
  await expect(keep).toBeFocused();
  await keep.click();
  await expect(eyes).toHaveValue("Silver eyes");
  await captureEvidence(page, { path: process.env.CAST_SCREENSHOT_ROOT ? `${process.env.CAST_SCREENSHOT_ROOT}/protagonist-workspace-${width}.png` : info.outputPath(`protagonist-workspace-${width}.png`) });
  // Opening another section with unsaved edits asks first; staying keeps them.
  await section("Identity").getByRole("button", { name: "Edit", exact: true }).click();
  await appearance.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(eyes).toHaveValue("Silver eyes");
  await appearance.getByRole("button", { name: "Save", exact: true }).click();
  await expect(appearance.getByRole("status")).toContainText("Saved Eyes.");
  await expect(appearance).toContainText("Silver eyes");

  const identity = section("Identity");
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByLabel("Name", { exact: true }).fill("Edited protagonist");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Name.");
  await expect(dialog.locator(".character-page h1")).toHaveText("Edited protagonist");

  expect(puts()).toHaveLength(2);
  expect(puts()[0]?.body).toMatchObject({ name: "The Observer", profile: { appearance: { eyes: "Silver eyes" } } });
  expect(puts()[1]?.body).toMatchObject({ name: "Edited protagonist", profile: { appearance: { eyes: "Silver eyes" } } });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  expect(errors).toEqual([]);
});
