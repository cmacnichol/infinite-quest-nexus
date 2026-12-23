import { expect, test, type Page } from "@playwright/test";
import { chooseOption, tick } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });
const evidence = "test-results/review-assets/web-next-worlds-and-campaigns";
const created = "00000000-0000-4000-8000-000000000900";
const person = (id: string, name: string, extra: object = {}) => ({ id, name, campaignUse: "supporting", startingCastDefault: false, alwaysInContext: false, role: "", summary: "", ...extra });

async function open(page: Page, response: object = {}) {
  const fixture = legacyUiFixture({ turnCount: 0, worldCount: 2, campaignCount: 1 });
  for (const world of fixture.worlds) Object.assign(world, { status: "active", latestVersionNumber: 1 });
  await installLegacyUiFixture(page, fixture);
  await page.route("**/api/v1/meta", route => route.fulfill({ json: { application: { name: "Infinite Quest Nexus", version: "1.0.0", commit: null, builtAt: null }, capabilities: { systemArchive: false, castPresets: true, castContext: true } } }));
  await page.route("**/api/v1/world-versions/*/playable-characters", route => route.fulfill({ json: {
    characters: ["Iven", "Mara"].map(name => ({ id: name.toLowerCase(), name, rpgStatCount: 0, defaultTriggerCount: 0 })),
    startingCastCandidates: [person("mara", "Mara", { campaignUse: "both", startingCastDefault: true }), person("sera", "Sera", { role: "Guide", summary: "Knows every pier.", startingCastDefault: true }), person("tobin", "Tobin")],
    readiness: { ready: true, issues: [] }
  } }));
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/v1/campaigns", route => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 201, json: { ...fixture.campaigns[0], id: created, status: "active", activeTurnNumber: 0, selectedCharacterId: "iven", selectedCharacterName: "Iven", textProviderProfileId: null, imageProviderProfileId: null, ...response } });
  });
  await page.goto("/app/campaigns");
  await page.getByRole("button", { name: "New campaign" }).click();
  const dialog = page.getByRole("dialog", { name: "New campaign" });
  await expect(dialog).toBeVisible();
  return { fixture, dialog, sent };
}

test("a campaign starts from a published world with a character and a cast, using the keyboard and the pointer", async ({ page }) => {
  const { fixture, dialog, sent } = await open(page);
  await expect(page.getByRole("combobox", { name: "World" })).toBeFocused();
  await chooseOption(dialog.locator('[data-campaign-field="world"]'), fixture.worldVersionId);
  await expect(dialog.locator('[data-campaign-field="character"]')).toHaveJSProperty("disabled", false);
  await dialog.getByRole("textbox", { name: "Campaign title" }).fill("Night watch");
  await dialog.getByRole("button", { name: "Create and start" }).click();
  await expect(dialog.getByRole("combobox", { name: "Player character" })).toBeFocused();
  await expect(dialog.getByText("Choose who the player is.")).toBeVisible();
  await chooseOption(dialog.locator('[data-campaign-field="character"]'), "iven");
  await tick(dialog.getByRole("checkbox", { name: "Tobin", exact: true }), true);
  await tick(dialog.getByRole("checkbox", { name: "Always include Sera" }), true);
  await tick(dialog.getByRole("checkbox", { name: "Mara", exact: true }), false);
  await expect(dialog.getByText(/2 of 30 selected/u)).toBeVisible();
  await captureEvidence(page, { path: `${evidence}/new-campaign.png` });
  await dialog.getByRole("button", { name: "Create only" }).click();
  await expect(page).toHaveURL(new RegExp(`/app/campaigns/${created}/overview$`, "u"));
  expect(sent).toEqual([expect.objectContaining({ title: "Night watch", worldVersionId: fixture.worldVersionId, selectedCharacterId: "iven", characterTracking: "track_and_use",
    startingCast: [{ characterId: "sera", alwaysInContext: true }, { characterId: "tobin", alwaysInContext: false }] })]);
});

test("a campaign that lost a character is explained before the story opens", async ({ page }) => {
  const { fixture, dialog } = await open(page, { skippedStartingCast: [{ characterId: "sera", name: "Sera", aliases: [], reason: "invalid_name" }] });
  await chooseOption(dialog.locator('[data-campaign-field="world"]'), fixture.worldVersionId);
  await chooseOption(dialog.locator('[data-campaign-field="character"]'), "mara");
  await dialog.getByRole("textbox", { name: "Campaign title" }).fill("Night watch");
  await dialog.getByRole("button", { name: "Create and start" }).click();
  await expect(dialog.locator(".create-campaign-status")).toContainText("Sera was left out because the name cannot be used.");
  await expect(dialog.getByRole("button", { name: "Open story" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/app/story/${created}`, "u"));
});

for (const width of [1280, 390]) test(`the dialog fits, and Escape asks before the choices are lost, at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  const { fixture, dialog, sent } = await open(page);
  await chooseOption(dialog.locator('[data-campaign-field="world"]'), fixture.worldVersionId);
  await dialog.getByText("Play mode and character tracking").click();
  await expect(dialog.getByRole("combobox", { name: "Play Mode" })).toBeVisible();
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  // The title and the buttons stay in view while the choices scroll between them.
  await expect(dialog.getByRole("heading", { name: "New campaign" })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole("button", { name: "Create and start" })).toBeInViewport({ ratio: 1 });
  await captureEvidence(page, { path: `${evidence}/new-campaign-${width}.png` });
  await page.keyboard.press("Escape");
  const question = page.getByRole("dialog", { name: "Discard this campaign?" });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await question.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New campaign" })).toBeFocused();
  expect(sent).toEqual([]);
});
