import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { NON_STARTING_ACTIONS, ROLE_EDITS, campaignId, expectMoreActions, ids, openCard, pointOfViewInCharacters, routeCharactersApi, section, statusAndDetailsInCharacters, type Origin } from "./helpers/campaign-characters-fixture.js";
import { captureViewport, setZoom, zoomContext } from "./helpers/native-zoom.js";
import { captureEvidence } from "./helpers/evidence.js";
import { nightlyWhen } from "../helpers/test-scope.js";
import { tick } from "./helpers/controls.js";
import { webNextStory } from "./helpers/web-next-story.js";

/**
 * Phase 5's Characters journeys, run in web-next's story view (/app/story/{id}). The header's Characters button
 * opens the shared Characters panel; each origin's page edits one section, saves and undoes. The campaign's
 * Characters page and the #characters/starting deep link open the Starting Character's page. No second editor is reachable.
 */
const appOrigin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
const storyPath = `/app/story/${campaignId}`;
const screenshotRoot = process.env.CAST_SCREENSHOT_ROOT ?? "test-results/web-next-campaign-characters-page";
type Theme = "light" | "dark";
type Options = { turnControlStyle?: "flexible_action" | "flexible_scene"; theme?: Theme; path?: string; delayCampaign?: number };

/** Routes the stateful API, pins the theme, and loads the page. A story path waits until the campaign has loaded. */
async function fixture(page: Page, { turnControlStyle = "flexible_action", theme = "light", path = storyPath, delayCampaign = 0 }: Options = {}) {
  await page.emulateMedia({ colorScheme: theme });
  const api = await routeCharactersApi(page, turnControlStyle);
  if (delayCampaign) await page.route("**/api/v1/campaigns/*/sync-status", async route => { await new Promise(done => setTimeout(done, delayCampaign)); await route.fallback(); });
  await page.goto(`${appOrigin}${path}`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  if (path === storyPath) await expect(page.locator(webNextStory.characters)).toBeEnabled();
  return api;
}

/** The story header's own Characters button, outside Campaign Tools. */
async function openCharacters(page: Page): Promise<Locator> {
  const button = page.locator(webNextStory.characters);
  await expect(page.getByRole("button", { name: "Characters", exact: true })).toBeVisible();
  await expect(button).toBeVisible();
  await expect(page.locator("[data-shell-campaign-menu] wa-dropdown").locator(webNextStory.characters)).toHaveCount(0);
  await button.click();
  const dialog = page.locator("dialog.cast-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".cast-roster-card")).toHaveCount(4);
  // The Starting Character is listed first.
  await expect(dialog.locator(".cast-roster-card").first()).toHaveAttribute("data-character-id", ids.starting);
  return dialog;
}

/** No other editor for a campaign character exists or is offered anywhere in web-next's story view. */
async function expectNoSecondEditor(page: Page) {
  await expect(page.locator("dialog.characters-workspace, .characters-workspace")).toHaveCount(0);
  for (const action of ["open-characters", "edit-character-profile"]) await expect(page.locator(`wa-dropdown-item[value="${action}"]`)).toHaveCount(0);
  for (const name of ["Edit main character", "Edit Character Profile", "Edit character"])
    await expect(page.getByRole("button", { name, exact: true, includeHidden: true })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(/main character/iu);
}

/** Campaign Tools no longer lists Characters or Edit Character Profile. */
async function expectToolsWithoutCharacters(page: Page) {
  const commands = page.locator("[data-shell-campaign-menu]").getByRole("menuitem");
  await page.locator(webNextStory.tools).click();
  await expect(commands.first()).toBeVisible();
  expect((await commands.allTextContents()).filter(name => /Characters|Character Profile/u.test(name))).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(commands.first()).toBeHidden();
}

async function shoot(page: Page, name: string) {
  await mkdir(screenshotRoot, { recursive: true });
  await captureEvidence(page, { path: resolve(screenshotRoot, `${name}.png`), fullPage: true });
}

/** Nothing in the header overlaps or runs past its edge. On a narrower screen Characters and Campaign Tools have their own row. */
async function expectHeaderFits(page: Page) {
  await expect(page.getByRole("button", { name: "Campaign Tools", exact: true })).toBeVisible();
  const overlaps = await page.locator(".site-header").evaluate(header => {
    const parts = [...header.querySelectorAll<HTMLElement>(".brand, .site-nav, .theme-toggle, [data-shell-command], .command-menu__trigger")].map(element => ({ name: element.textContent!.trim(), box: element.getBoundingClientRect() }));
    return parts.flatMap((one, index) => parts.slice(index + 1)
      .filter(({ box }) => Math.min(one.box.right, box.right) - Math.max(one.box.left, box.left) > 1 && Math.min(one.box.bottom, box.bottom) - Math.max(one.box.top, box.top) > 1)
      .map(other => `${one.name} / ${other.name}`));
  });
  expect(overlaps).toEqual([]);
  expect(await page.locator(".site-header").evaluate(header => header.scrollWidth <= header.clientWidth)).toBe(true);
}

const noOverflow = (dialog: Locator) => dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1);

for (const width of [1366, 390]) {
  test(`Starting Character journey at ${width}px: mixed Story save, Undo and Organize`, async ({ page }) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    const api = await fixture(page);
    await expectToolsWithoutCharacters(page);
    // The story draft survives the workspace.
    const draft = page.locator(webNextStory.draft);
    await draft.fill("Walk to the coast.");
    const dialog = await openCharacters(page);
    await openCard(dialog, "starting");
    await expect(dialog.locator(".character-page-badges")).toContainText("Started as");
    await expect(dialog.locator(".character-page-badges")).toContainText("Point of view");
    await expect(dialog.getByRole("button", { name: "Pin", exact: true })).toHaveCount(0);
    await expectMoreActions(dialog, []);
    await expectNoSecondEditor(page);

    // A mixed Story save: Personality belongs to the profile and Goals is a State Edit. One request saves both.
    const story = section(dialog, "Story");
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await story.getByLabel("Personality", { exact: true }).fill("Wary");
    await story.getByLabel("Goals", { exact: true }).fill("Reach the coast");
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Personality and Goals.");
    expect(api.writes.map(write => `${write.method} ${write.path.split(`/campaigns/${campaignId}`)[1]}`)).toEqual([`PUT /cast/${ids.starting}/starting-profile`]);
    expect(api.writes[0]!.body.profile.story.personality).toBe("Wary");
    expect(api.writes[0]!.body.situation).toEqual([{ action: "set", field: "story.goals", value: "Reach the coast" }]);
    await expect(story).toContainText("Wary"); await expect(story).toContainText("Reach the coast");

    // Undo puts both back, in one request too.
    await story.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Undone.");
    expect(api.writes).toHaveLength(2);
    expect(api.starting.profile.story.personality).toBe("Quiet");
    expect(api.overrides[ids.starting]!["story.goals"]).toBe("Deliver the letter");
    await expect(story).toContainText("Quiet"); await expect(story).toContainText("Deliver the letter");

    // Organize with AI proposes, then Apply makes one profile PUT marked as AI-organized.
    const before = api.writes.length;
    await dialog.getByRole("button", { name: "Organize with AI", exact: true }).click();
    const review = dialog.locator(".profile-organize-review");
    await expect(review).toContainText("Proposed: Keep the letter safe");
    await review.getByRole("button", { name: "Apply selected", exact: true }).click();
    await expect(dialog.locator(".cast-organize")).toContainText("Applied the selected proposals.");
    // The proposal is a POST to /character-profile/organize; Apply is the only write after it.
    const organized = api.writes.slice(before).filter(write => !write.path.endsWith("/character-profile/organize"));
    expect(organized.map(write => `${write.method} ${write.path.split(`/campaigns/${campaignId}`)[1]}`)).toEqual([`PUT /cast/${ids.starting}/starting-profile`]);
    expect(organized[0]!.body).toMatchObject({ editSource: "ai_organized", profile: { story: { motivations: "Keep the letter safe" } } });
    await expect(story).toContainText("Keep the letter safe");
    await expectNoSecondEditor(page);
    expect(await noOverflow(dialog)).toBe(true);

    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(draft).toHaveValue("Walk to the coast.");
    expect(errors).toEqual([]);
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

    const { before, after } = ROLE_EDITS[origin];
    const identity = section(dialog, "Identity");
    await expect(identity).toContainText(before);
    await identity.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(identity.getByLabel("Role", { exact: true })).toHaveValue(before);
    await identity.getByLabel("Role", { exact: true }).fill(after);
    await identity.getByRole("button", { name: "Save", exact: true }).click();
    await expect(identity.getByRole("status")).toContainText("Saved Role.");
    await expect(identity).toContainText(after);
    // A Starting Cast Character's authored role saves through authored-profile; the others are cast overrides.
    const saved = api.writes.at(-1)!;
    if (origin === "startingCast") expect(saved).toMatchObject({ method: "POST", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}/authored-profile`, body: { set: { "story.role": after } } });
    else expect(saved).toMatchObject({ method: "PATCH", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}`, body: { setOverrides: { "story.role": after } } });
    expect(api.writes.filter(write => write.path.endsWith("/starting-profile"))).toEqual([]);

    const count = api.writes.length;
    await identity.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(identity.getByRole("status")).toContainText("Undone.");
    expect(api.writes).toHaveLength(count + 1);
    await expect(identity).toContainText(before);
    await expect(identity).not.toContainText(after);
    await expectNoSecondEditor(page);
    expect(await noOverflow(dialog)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("a status set by the story can be changed and undone, and older appearance text can be removed", async ({ page }) => {
  const api = await fixture(page);
  await statusAndDetailsInCharacters(api, () => openCharacters(page));
});

test("the selector, the Point of view badge and the checkbox stay in step", async ({ page }) => {
  await fixture(page, { turnControlStyle: "flexible_scene" });
  await pointOfViewInCharacters(page, () => openCharacters(page));
});

for (const origin of ["startingCast", "discovered", "added"] as const) test(`Available as point of view: tick it in Identity Edit on ${origin}, Save, reload, and it is still ticked`, async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const api = await fixture(page, { turnControlStyle: "flexible_scene" });
  let dialog = await openCharacters(page);
  // The Starting Character's box is checked and locked.
  await openCard(dialog, "starting");
  const startingBox = section(dialog, "Identity").getByRole("checkbox", { name: "Available as point of view", exact: true });
  await expect(startingBox).toBeChecked(); await expect(startingBox).toBeDisabled();
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await openCard(dialog, origin);
  const identity = section(dialog, "Identity");
  const box = identity.getByRole("checkbox", { name: "Available as point of view", exact: true });
  await expect(box).not.toBeChecked(); await expect(box).toBeDisabled();
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toBeEnabled();
  await tick(box, true);
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Available as point of view.");
  await expect(box).toBeChecked(); await expect(box).toBeDisabled();
  expect(api.writes.at(-1)).toMatchObject({ method: "PATCH", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}`, body: { pointOfViewEligible: true } });
  await page.reload();
  await expect(page.locator(webNextStory.characters)).toBeEnabled();
  dialog = await openCharacters(page);
  await openCard(dialog, origin);
  await expect(section(dialog, "Identity").getByRole("checkbox", { name: "Available as point of view", exact: true })).toBeChecked();
  await expectNoSecondEditor(page);
  expect(errors).toEqual([]);
});

test("the campaign's Characters page links to the workspace and to the Starting Character", async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await fixture(page, { path: `/app/campaigns/${campaignId}/character` });
  const link = page.getByRole("link", { name: "Open the Starting Character", exact: true });
  await expect(link).toHaveAttribute("href", `${storyPath}#characters/starting`);
  await expect(page.getByRole("link", { name: "Open Characters", exact: true })).toHaveAttribute("href", `${storyPath}#characters`);
  // The page has the settings. A profile is not edited there.
  await expect(page.locator("#campaign-section").locator("wa-input, wa-textarea, input, textarea")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(/main character/iu);
  await link.click();
  await expect(page).toHaveURL(`${appOrigin}${storyPath}#characters/starting`);
  const dialog = page.locator("dialog.cast-dialog");
  await expect(dialog.locator(".character-page h1")).toHaveText("Iven");
  await expectNoSecondEditor(page);
  expect(errors).toEqual([]);
});

test("#characters/starting opens the Starting Character's page from a cold load before the campaign has loaded", async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await fixture(page, { path: `${storyPath}#characters/starting`, delayCampaign: 1_500 });
  const dialog = page.locator("dialog.cast-dialog");
  await expect(dialog.locator(".character-page h1")).toHaveText("Iven");
  await expect(dialog.locator(".character-page-badges")).toContainText("Started as");
  await expectNoSecondEditor(page);
  expect(errors).toEqual([]);
});

test("#characters opens the workspace from a cold load", async ({ page }) => {
  await fixture(page, { path: `${storyPath}#characters` });
  const dialog = page.locator("dialog.cast-dialog");
  await expect(dialog.locator(".cast-roster-card")).toHaveCount(4);
  await expect(dialog.locator(".cast-roster-card").first()).toHaveAttribute("data-character-id", ids.starting);
  await expect(dialog.locator(".character-page")).toHaveCount(0);
  await expectNoSecondEditor(page);
});

test("#characters/starting stays in the address when the panel fails to open, so a browser reload opens it", async ({ page }) => {
  let offline = true;
  const api = await routeCharactersApi(page, "flexible_action");
  await page.route(`**/api/v1/campaigns/${campaignId}/cast/${ids.starting}`, route => offline ? route.abort() : route.fallback());
  await page.goto(`${appOrigin}${storyPath}#characters/starting`);
  const dialog = page.locator("dialog.cast-dialog");
  await expect(dialog).toContainText("Could not load this character");
  await expect(page).toHaveURL(`${appOrigin}${storyPath}#characters/starting`);
  offline = false;
  await page.reload();
  await expect(dialog.locator(".character-page h1")).toHaveText("Iven");
  await expect(page).toHaveURL(`${appOrigin}${storyPath}`);
  expect(api.writes).toEqual([]);
});

for (const width of [1081, 1161, 1300, 1481]) test(`the story header fits at ${width}px, and Characters and Campaign Tools can be clicked`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page);
  await expectHeaderFits(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const selector of [webNextStory.characters, webNextStory.tools]) await expect(page.locator(selector)).toBeInViewport({ ratio: 1 });
  await expectToolsWithoutCharacters(page);
  await openCharacters(page);
});

for (const [theme, shadow] of [["light", "rgba(16, 20, 24, 0.18) 0px 12px 32px 0px"], ["dark", "rgba(0, 0, 0, 0.5) 0px 12px 32px 0px"]] as const) test(`the Characters dialog shadow in the ${theme} theme`, async ({ page }) => {
  await fixture(page, { theme });
  await expect(await openCharacters(page)).toHaveCSS("box-shadow", shadow);
});

for (const theme of ["light", "dark"] as const) for (const width of [1366, 390]) test(`cards, every origin's page and the lock notice fit at ${width}px in ${theme} theme`, nightlyWhen(theme === "dark"), async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, { theme, turnControlStyle: "flexible_scene" });
  await expectHeaderFits(page);
  await shoot(page, `header-${width}-${theme}`);
  const dialog = await openCharacters(page);
  await shoot(page, `cards-${width}-${theme}`);
  for (const origin of ["starting", "startingCast", "discovered", "added"] as Origin[]) {
    await openCard(dialog, origin);
    expect(await noOverflow(dialog)).toBe(true);
    await shoot(page, `${origin}-${width}-${theme}`);
    if (origin === "discovered") {
      await dialog.getByRole("button", { name: "More actions", exact: true }).click();
      await expect(dialog.getByRole("menu")).toBeVisible();
      await shoot(page, `discovered-menu-${width}-${theme}`);
      await dialog.getByRole("button", { name: "More actions", exact: true }).click();
    }
    await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
    await expect(dialog.locator(".cast-roster-card")).toHaveCount(4);
  }
  // The lock notice: a generation starts while the Starting Character's Story section is open with an edit in it.
  await openCard(dialog, "starting");
  const story = section(dialog, "Story");
  await story.getByRole("button", { name: "Edit", exact: true }).click();
  await story.getByLabel("Personality", { exact: true }).fill("Wary");
  api.setGenerationPending(true);
  await expect(dialog.locator(".character-page-lock")).toBeVisible({ timeout: 10_000 });
  await expect(story.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await shoot(page, `starting-locked-${width}-${theme}`);
  await expectNoSecondEditor(page);
  expect(errors).toEqual([]);
});

for (const origin of ["starting", "startingCast", "discovered", "added"] as const) test(`${origin} page opens and cancels a section edit at native 200 percent zoom`, async ({}, info) => {
  const context = await zoomContext(info, "web-next-characters-native-zoom-");
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await fixture(page);
    await setZoom(context, page, appOrigin);
    const dialog = await openCharacters(page);
    await openCard(dialog, origin);
    await captureViewport(context, page, screenshotRoot, `${origin}-native-zoom-200`);
    const story = section(dialog, "Story");
    const edit = story.getByRole("button", { name: "Edit", exact: true });
    await edit.focus(); await expect(edit).toBeInViewport(); await page.keyboard.press("Enter");
    const save = story.getByRole("button", { name: "Save", exact: true });
    await save.scrollIntoViewIfNeeded(); await expect(save).toBeInViewport();
    expect(await noOverflow(dialog)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await captureViewport(context, page, screenshotRoot, `${origin}-native-zoom-200-editing`);
    await story.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(save).toHaveCount(0);
    await expectNoSecondEditor(page);
  } finally { await context.close(); }
});
