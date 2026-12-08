import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { NON_STARTING_ACTIONS, ROLE_EDITS, campaignId, expectMoreActions, ids, openCard, openStoryPage, pointOfViewInCharacters, routeCharactersApi, section, statusAndDetailsInCharacters } from "./helpers/campaign-characters-fixture.js";
import { captureViewport, setZoom, zoomContext } from "./helpers/native-zoom.js";
import { captureEvidence } from "./helpers/evidence.js";

/**
 * One journey per Characters origin on the Story page: open Characters from the story view, open the card,
 * edit one section and save, Undo, and check More actions. The Starting Character also saves a mixed Story
 * section in one request and runs Organize with AI. No second editor is reachable from any of them.
 */
const legacyPort = process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173";
const screenshotRoot = process.env.CAST_SCREENSHOT_ROOT ?? "test-results/campaign-characters-page";

async function fixture(page: Page, turnControlStyle: "flexible_action" | "flexible_scene" = "flexible_action") {
  const api = await routeCharactersApi(page, turnControlStyle);
  await openStoryPage(page);
  return api;
}

/** The story view's own Characters button, outside the Setup menu. */
async function openCharacters(page: Page): Promise<Locator> {
  const button = page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true });
  await expect(button).toBeVisible();
  await button.click();
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".cast-roster-card")).toHaveCount(4);
  // The Starting Character is listed first.
  await expect(dialog.locator(".cast-roster-card").first()).toHaveAttribute("data-character-id", ids.starting);
  return dialog;
}

/** No other editor for a campaign character exists or is offered anywhere on the page. */
async function expectNoSecondEditor(page: Page) {
  for (const id of ["editCharacterProfileDialog", "btnOpenEditCharacterProfile", "characterDialog"]) await expect(page.locator(`#${id}`)).toHaveCount(0);
  for (const name of ["Edit main character", "Edit Character Profile", "Edit character"])
    await expect(page.getByRole("button", { name, exact: true, includeHidden: true })).toHaveCount(0);
  await expect(page.locator("#campaignCastDialog")).not.toContainText(/main character/iu);
}

async function shoot(page: Page, name: string) {
  await mkdir(screenshotRoot, { recursive: true });
  await captureEvidence(page, { path: resolve(screenshotRoot, `${name}.png`), fullPage: true });
}

for (const width of [1366, 390]) {
  test(`Starting Character journey at ${width}px: mixed Story save, Undo and Organize`, async ({ page }) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    const api = await fixture(page);
    const dialog = await openCharacters(page);
    await shoot(page, `characters-cards-${width}`);
    await openCard(dialog, "starting");
    await expect(dialog.locator(".character-page-badges")).toContainText("Started as");
    await expect(dialog.locator(".character-page-badges")).toContainText("Point of view");
    await expect(dialog.getByRole("button", { name: "Pin", exact: true })).toHaveCount(0);
    await expectMoreActions(dialog, []);
    await expectNoSecondEditor(page);
    await shoot(page, `characters-starting-${width}`);

    // A mixed Story save: Personality belongs to the profile and Goals is a State Edit. One request saves both.
    const story = section(dialog, "Story");
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await story.getByLabel("Personality", { exact: true }).fill("Wary");
    await story.getByLabel("Goals", { exact: true }).fill("Reach the coast");
    await shoot(page, `characters-starting-story-edit-${width}`);
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Personality and Goals.");
    const saves = api.writes;
    expect(saves.map(write => `${write.method} ${write.path.split(`/campaigns/${campaignId}`)[1]}`)).toEqual([`PUT /cast/${ids.starting}/starting-profile`]);
    expect(saves[0]!.body.profile.story.personality).toBe("Wary");
    expect(saves[0]!.body.situation).toEqual([{ action: "set", field: "story.goals", value: "Reach the coast" }]);
    await expect(story).toContainText("Wary"); await expect(story).toContainText("Reach the coast");

    // Undo puts both back, in one request too.
    await story.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Undone.");
    expect(api.writes).toHaveLength(2);
    expect(api.starting.profile.story.personality).toBe("Quiet");
    expect(api.overrides[ids.starting]!["story.goals"]).toBe("Deliver the letter");
    await expect(story).toContainText("Quiet"); await expect(story).toContainText("Deliver the letter");

    // Organize with AI proposes, then applies only the ticked fields through the profile.
    const before = api.writes.length;
    await dialog.getByRole("button", { name: "Organize with AI", exact: true }).click();
    const review = dialog.locator(".profile-organize-review");
    await expect(review).toContainText("Proposed: Keep the letter safe");
    await shoot(page, `characters-starting-organize-${width}`);
    await review.getByRole("button", { name: "Apply selected", exact: true }).click();
    await expect(dialog.locator(".cast-organize")).toContainText("Applied the selected proposals.");
    const organized = api.writes.slice(before).filter(write => write.path.endsWith("/character-profile"));
    expect(organized).toHaveLength(1);
    expect(organized[0]!.body).toMatchObject({ editSource: "ai_organized", profile: { story: { motivations: "Keep the letter safe" } } });
    await expect(story).toContainText("Keep the letter safe");
    await expectNoSecondEditor(page);
    expect(errors).toEqual([]);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  });

  for (const origin of ["startingCast", "discovered", "added"] as const) test(`${origin} journey at ${width}px: Identity Edit, Save, Undo and More actions`, async ({ page }) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    const api = await fixture(page);
    const dialog = await openCharacters(page);
    await openCard(dialog, origin);
    await expect(dialog.locator(".character-page-badges")).not.toContainText("Point of view");
    await expect(dialog.getByRole("button", { name: "Pin", exact: true })).toBeVisible();
    await expectMoreActions(dialog, NON_STARTING_ACTIONS);
    await expectNoSecondEditor(page);
    await shoot(page, `characters-${origin}-${width}`);

    // Role is in Identity for every origin.
    const { before, after } = ROLE_EDITS[origin];
    const story = section(dialog, "Identity");
    await expect(story).toContainText(before);
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(story.getByLabel("Role", { exact: true })).toHaveValue(before);
    await story.getByLabel("Role", { exact: true }).fill(after);
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Role.");
    await expect(story).toContainText(after);
    const saved = api.writes.at(-1)!;
    if (origin === "startingCast") expect(saved).toMatchObject({ method: "POST", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}/authored-profile`, body: { set: { "story.role": after } } });
    else expect(saved).toMatchObject({ method: "PATCH", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}`, body: { setOverrides: { "story.role": after } } });
    await shoot(page, `characters-${origin}-saved-${width}`);

    const count = api.writes.length;
    await story.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Undone.");
    expect(api.writes).toHaveLength(count + 1);
    await expect(story).toContainText(before);
    await expect(story).not.toContainText(after);
    await expectNoSecondEditor(page);
    expect(errors).toEqual([]);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  });
}

test("a status set by the story can be changed and undone, and older appearance text can be removed", async ({ page }) => {
  const api = await fixture(page);
  await statusAndDetailsInCharacters(api, () => openCharacters(page));
});

test("the selector, the Point of view badge and the checkbox stay in step", async ({ page }) => {
  await fixture(page, "flexible_scene");
  await pointOfViewInCharacters(page, () => openCharacters(page));
});

test("Available as point of view: tick it in Identity Edit on a Discovered character, Save, reload, and it is still ticked", async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const api = await fixture(page, "flexible_scene");
  let dialog = await openCharacters(page);
  // The Starting Character's box is checked and locked.
  await openCard(dialog, "starting");
  const startingBox = section(dialog, "Identity").getByLabel("Available as point of view", { exact: true });
  await expect(startingBox).toBeChecked(); await expect(startingBox).toBeDisabled();
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await openCard(dialog, "discovered");
  const identity = section(dialog, "Identity");
  const box = identity.getByLabel("Available as point of view", { exact: true });
  // Read-only outside Edit; Identity's Edit opens it with the section's other fields.
  await expect(box).not.toBeChecked(); await expect(box).toBeDisabled();
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toBeEnabled();
  await box.check();
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Available as point of view.");
  await expect(box).toBeChecked(); await expect(box).toBeDisabled();
  expect(api.writes.at(-1)).toMatchObject({ method: "PATCH", path: `/api/v1/campaigns/${campaignId}/cast/${ids.discovered}`, body: { pointOfViewEligible: true, expectedCharacterRevision: 0 } });
  await shoot(page, "characters-discovered-point-of-view");
  await page.reload();
  await expect(page.locator("#storyTitle")).toHaveText("Characters fixture");
  dialog = await openCharacters(page);
  await openCard(dialog, "discovered");
  await expect(section(dialog, "Identity").getByLabel("Available as point of view", { exact: true })).toBeChecked();
  await expectNoSecondEditor(page);
  expect(errors).toEqual([]);
});

test("Available as point of view is hidden in a Game campaign", async ({ page }) => {
  await fixture(page);
  const dialog = await openCharacters(page);
  await openCard(dialog, "discovered");
  await expect(section(dialog, "Identity")).toBeVisible();
  await expect(dialog.getByText("Available as point of view")).toHaveCount(0);
});

for (const origin of ["starting", "startingCast", "discovered", "added"] as const) test(`${origin} page opens and cancels a section edit at native 200 percent zoom`, async ({}, info) => {
  const context = await zoomContext(info, "characters-native-zoom-");
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await fixture(page);
    await setZoom(context, page, `http://127.0.0.1:${legacyPort}`);
    const dialog = await openCharacters(page);
    await openCard(dialog, origin);
    await captureViewport(context, page, screenshotRoot, `characters-${origin}-native-zoom-200`);
    const story = section(dialog, "Story");
    const edit = story.getByRole("button", { name: "Edit", exact: true });
    await edit.focus(); await expect(edit).toBeInViewport(); await page.keyboard.press("Enter");
    const save = story.getByRole("button", { name: "Save", exact: true });
    await save.scrollIntoViewIfNeeded(); await expect(save).toBeInViewport();
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await captureViewport(context, page, screenshotRoot, `characters-${origin}-native-zoom-200-editing`);
    await story.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(save).toHaveCount(0);
    await expectNoSecondEditor(page);
  } finally { await context.close(); }
});
