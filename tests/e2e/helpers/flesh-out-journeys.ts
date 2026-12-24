import { expect, test, type Locator, type Page } from "@playwright/test";
import { campaignId, openCard, routeCharactersApi, section } from "./campaign-characters-fixture.js";
import { captureEvidence } from "./evidence.js";
import { chooseOption, tick } from "./controls.js";

export type FleshOutHost = { name: string; /** Opens the story of a Storyteller campaign. */ load(page: Page): Promise<void>; characters(page: Page): Locator };

const button = (scope: Locator | Page, name: string) => scope.getByRole("button", { name, exact: true });
const panel = (dialog: Locator) => dialog.getByRole("region", { name: "Flesh out", exact: true });
const row = (dialog: Locator, label: string) => panel(dialog).getByRole("group", { name: label, exact: true });

export function fleshOutJourneys(host: FleshOutHost) {
  async function load(page: Page) {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    const api = await routeCharactersApi(page, "flexible_scene", { fleshOut: true });
    const sent = () => api.writes.map(({ method, path }) => `${method} ${path.split(`/campaigns/${campaignId}`)[1]!.replace(/[0-9a-f-]{36}/gu, "*")}`);
    await host.load(page);
    return { ...api, errors, sent, dialog: page.locator("#campaignCastDialog") };
  }
  async function open(page: Page) {
    const api = await load(page); await host.characters(page).click();
    await expect(api.dialog.locator(".cast-roster-card").first()).toBeVisible();
    return api;
  }

  test(`${host.name}: suggestions are chosen field by field, saved together and undone together`, async ({ page }) => {
    const { dialog, sent, overrides, characters, errors } = await open(page), tobin = Object.values(characters).find(person => person.name === "Tobin")!.id;
    await openCard(dialog, "added");
    await button(dialog, "Flesh out").click(); await button(panel(dialog), "Generate complete character").click();
    const role = row(dialog, "Role"), motivations = row(dialog, "Motivations"), eyes = row(dialog, "Eyes");
    // Every value starts ticked, and a field without a value is named.
    await expect(role.getByRole("checkbox")).toBeChecked(); await expect(role).toContainText("From the story"); await expect(role.getByText("Tobin, the smith, lowers his hammer.", { exact: true })).toBeVisible();
    await expect(panel(dialog)).toContainText("Still empty: Hair.");
    await expect(motivations.getByRole("checkbox")).toBeChecked(); await expect(eyes.getByRole("checkbox")).toBeChecked(); await expect(motivations).toContainText("Suggested");
    await button(panel(dialog), "Clear all").click(); await expect(motivations.getByRole("checkbox")).not.toBeChecked(); await expect(button(panel(dialog), "Save selected")).toBeDisabled(); await expect(button(panel(dialog), "Select all")).toBeFocused();
    await motivations.getByRole("textbox").fill("Buy the forge"); await expect(motivations.getByRole("checkbox")).toBeChecked();
    await tick(eyes.getByRole("checkbox"), true); await expect(role.getByRole("checkbox")).not.toBeChecked();
    expect(overrides[tobin]).toEqual({});
    await button(panel(dialog), "Save selected").click();
    await expect(panel(dialog)).toHaveCount(0);
    expect(overrides[tobin]).toEqual({ "story.motivations": "Buy the forge", "appearance.eyes": "Grey" });
    await expect(dialog.locator(".character-page")).toContainText("Buy the forge");
    await button(dialog, "Undo").first().click();
    await expect.poll(() => overrides[tobin]).toEqual({});
    expect(sent()).toEqual(["POST /cast/*/flesh-out-preview", "PATCH /cast/*", "PATCH /cast/*"]); expect(errors).toEqual([]);
  });

  test(`${host.name}: an automatic run is reviewed from Needs attention`, async ({ page }) => {
    const { dialog, sent, overrides, characters, errors } = await open(page), mara = Object.values(characters).find(person => person.name === "Mara")!.id;
    await button(dialog, "Needs attention (1)").click();
    await expect(dialog.getByRole("heading", { name: "Suggested details (1)", exact: true })).toBeVisible();
    await button(dialog, "Mara · 2 suggestions").click();
    await expect(panel(dialog)).toContainText("These suggestions were made when the character was added.");
    await button(panel(dialog), "Save selected").click();
    await expect(panel(dialog)).toHaveCount(0);
    await expect(section(dialog, "Story")).toContainText("Keep the gate shut until dawn");
    expect(overrides[mara]).toEqual({ "story.motivations": "Keep the gate shut until dawn", "story.personality": "Patient and dry" });
    await button(dialog, "Back to review").click();
    await expect(dialog.getByText("No identity questions.", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("heading", { name: /^Suggested details/u })).toHaveCount(0);
    expect(sent()).toEqual(["POST /cast/flesh-out/*/resolve"]); expect(errors).toEqual([]);
  });

  test(`${host.name}: the notice for a character with only a name opens Flesh out`, async ({ page }) => {
    const { dialog, sent, errors } = await load(page);
    await chooseOption(page.locator("#pointOfViewSelect"), { label: "Tobin" });
    await expect(page.locator("#pointOfViewNotice")).toHaveText("Only a name so far.");
    await button(page, "Flesh out").click();
    await expect(dialog.locator(".character-page h1")).toHaveText("Tobin"); await expect(panel(dialog)).toBeFocused();
    // Opening it makes no provider call.
    expect(sent()).toEqual([]); expect(errors).toEqual([]);
  });

  test(`${host.name}: a new character for this scene is added and opens on their page`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog, sent, errors } = await open(page);
    await button(dialog, "New character for this scene").click(); await dialog.getByLabel("Direction (optional)", { exact: true }).fill("Someone from the river");
    await button(dialog, "Suggest characters").click();
    const add = button(dialog.getByRole("article", { name: "Corin Vale", exact: true }), "Add Corin Vale");
    await expect(add).toBeVisible(); expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44); expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(sent()).toEqual(["POST /cast/scene-suggestions"]); await add.click();
    await expect(dialog.locator(".character-page h1")).toHaveText("Corin Vale"); await expect(dialog).toContainText("They stay pinned until the story mentions them."); await expect(button(dialog, "Unpin")).toBeVisible();
    await expect(dialog.locator(".character-page")).toContainText("Ferry pilot");
    expect(sent()).toEqual(["POST /cast/scene-suggestions", "POST /cast/scene-characters"]); expect(errors).toEqual([]);
  });

  test(`${host.name}: the suggestions fit a narrow screen`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog, errors } = await open(page);
    await openCard(dialog, "added"); await button(dialog, "Flesh out").click(); await button(panel(dialog), "Generate complete character").click();
    await expect(row(dialog, "Role")).toBeVisible();
    for (const target of [dialog, panel(dialog)]) expect(await target.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    for (const label of ["Role", "Motivations", "Eyes"]) { const box = (await row(dialog, label).boundingBox())!; expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(390); }
    await captureEvidence(page, { path: info.outputPath("flesh-out-390.png") }); expect(errors).toEqual([]);
  });
}
