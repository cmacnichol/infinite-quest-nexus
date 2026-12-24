import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { campaignId, ids, openCard, routeCharactersApi, section, vanes, type CharactersApiOptions } from "./campaign-characters-fixture.js";
import { tabTo } from "./keyboard.js";
import { captureViewport, setZoom, zoomContext } from "./native-zoom.js";
import { captureEvidence } from "./evidence.js";
import { nightlyWhen } from "../../helpers/test-scope.js";
import { chooseOption } from "./controls.js";

/** Where a person uses the Characters panel, and where that person finds the campaign's character settings. */
export type MatchingHost = {
  name: string; origin: string;
  /** The themes to photograph; null for a host with one look. */
  themes: readonly ("light" | "dark" | null)[];
  /** Loads the page; `characters` is its button that opens the panel. */
  load(page: Page): Promise<void>; characters(page: Page): Locator;
  /** Goes from the open panel to the settings, and from there back to the page with the Characters button. */
  toSettings(page: Page, dialog: Locator): Promise<void>; fromSettings(page: Page): Promise<void>;
  /** False when the settings are another host's page, which that host photographs. */
  ownSettings: boolean;
};

const LOCK = "Finish or resolve the current generation before editing characters.";
const NOTICE = "Characters are now matched automatically when the match is clear. This applies to new turns only.";
const screenshotRoot = process.env.CAST_SCREENSHOT_ROOT ?? "test-results/character-matching";

const button = (scope: Locator, name: string) => scope.getByRole("button", { name, exact: true });
const group = (dialog: Locator, name: string) => dialog.getByRole("region", { name, exact: true });
const status = (scope: Locator, text: string) => scope.getByRole("status").filter({ hasText: text });
const questions = (dialog: Locator, count: number) => dialog.getByRole("heading", { name: `Identity questions (${count})`, exact: true });
const settingsSection = (page: Page) => page.getByRole("region", { name: "Character tracking and matching", exact: true });
/** Whether a focused field's ring covers the text of the label around it. */
const ringCoversLabel = (field: Locator) => field.evaluate(node => {
  const text = document.createRange(); text.selectNodeContents((node as HTMLInputElement).labels![0]!);
  if (node.closest("label")) text.selectNode(node.closest("label")!.firstChild!);
  const label = text.getBoundingClientRect(), box = node.getBoundingClientRect(), style = getComputedStyle(node), ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
  return label.bottom > box.top - ring && label.top < box.bottom + ring && label.right > box.left - ring && label.left < box.right + ring;
});
const fits = (element: Locator) => element.evaluate(node => node.scrollWidth <= node.clientWidth + 1);

export function characterMatchingJourneys(host: MatchingHost) {
  /** Loads the page without opening the panel. */
  async function load(page: Page, options: CharactersApiOptions = {}) {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    const api = await routeCharactersApi(page, "flexible_action", { review: true, ...options });
    /** Every write so far as its method, its path in the campaign and what it decides. */
    const sent = () => api.writes.map(({ method, path, body }) => [method, path.split(`/campaigns/${campaignId}`)[1]!.replace(/[0-9a-f-]{36}/gu, "*"),
      body.action ?? body.phrase ?? body.alias ?? body.name ?? body.characterMatching].filter(Boolean).join(" "));
    await host.load(page);
    return { ...api, sent, errors };
  }
  async function start(page: Page, options: CharactersApiOptions = {}) { return { ...await load(page, options), dialog: await openPanel(page) }; }
  async function openPanel(page: Page): Promise<Locator> {
    await host.characters(page).click();
    const dialog = page.locator("#campaignCastDialog");
    await expect(dialog.locator(".cast-roster-card").first()).toBeVisible();
    return dialog;
  }
  /** Opens Needs attention from the list. Its badge and the list show the same count. */
  async function openReview(dialog: Locator, count: number) {
    await button(dialog, `Needs attention (${count})`).click();
    await expect(questions(dialog, count)).toBeVisible();
  }
  async function answer(dialog: Locator, name: string, choice: string) {
    await group(dialog, name).getByRole("radio", { name: choice, exact: true }).check();
    await button(group(dialog, name), "Accept").click();
  }

  test(`${host.name}: the upgrade notice saves Always ask, and the settings show it and go back to automatic`, async ({ page }) => {
    const { dialog, sent, errors } = await start(page, { characterMatching: null });
    await expect(dialog).toContainText(NOTICE);
    await button(dialog, "Always ask").click();
    await expect(status(dialog, "Saved: Always ask. You can change this in the campaign settings.")).toBeVisible();
    await expect(dialog).not.toContainText(NOTICE);
    await host.toSettings(page, dialog);
    const settings = settingsSection(page);
    await expect(settings.getByRole("radio", { name: "Always ask", exact: true })).toBeChecked();
    await expect(settings).toContainText("Character matching: Always ask.");
    await settings.getByRole("radio", { name: "Automatic when confident", exact: true }).check();
    await expect(status(settings, "Character matching saved. It applies to turns from now on.")).toBeVisible();
    await expect(settings).toContainText("Character matching: Automatic when confident.");
    expect(sent()).toEqual(["PATCH strict", "PATCH confident_v3"]);
    // The campaign has a choice now, so the notice does not come back.
    await host.fromSettings(page); await openPanel(page);
    await expect(button(dialog, "Needs attention (5)")).toBeVisible();
    await expect(dialog).not.toContainText(NOTICE);
    expect(errors).toEqual([]);
  });

  test(`${host.name}: Not this person sends the passage to Needs attention, where it can be given to someone else`, async ({ page }) => {
    const { dialog, sent, errors } = await start(page);
    await button(dialog, "Matched automatically").click();
    const match = group(dialog, "“Aldous” is Aldous Vane");
    await expect(match).toContainText("On the pier, Aldous leans on the rail.");
    await button(match, "Not this person").click();
    await expect(status(dialog, "Undone. The passage is back in Needs attention.")).toBeVisible();
    await expect(match).toHaveCount(0);
    await button(dialog, "Open Needs attention").click();
    await expect(questions(dialog, 6)).toBeVisible();
    const passage = group(dialog, "Aldous");
    await expect(passage).toContainText("On the pier, Aldous leans on the rail.");
    await expect(passage.getByRole("radio")).toHaveCount(3);
    await expect(passage.getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(button(passage, "Accept")).toBeDisabled();
    // The badge counts the passage too.
    await button(dialog, "Back to characters").click();
    await openReview(dialog, 6);
    await chooseOption(passage.getByLabel("Existing character", { exact: true }), ids.added);
    await expect(passage.getByRole("radio", { name: "Same as Tobin", exact: true })).toBeChecked();
    await button(passage, "Accept").click();
    await expect(status(dialog, "Saved “Aldous” as Tobin.")).toBeVisible();
    await expect(questions(dialog, 5)).toBeVisible();
    await expect(passage).toHaveCount(0);
    await button(dialog, "Back to characters").click();
    await expect(button(dialog, "Needs attention (5)")).toBeVisible();
    expect(sent()).toEqual(["POST /cast/*/attachments/*/detach", "POST /cast/candidates/*/resolve attach"]);
    expect(errors).toEqual([]);
  });

  test(`${host.name}: Accept all suggestions leaves the ambiguous group`, async ({ page }) => {
    const { dialog, sent, characters, campaign, errors } = await start(page);
    await openReview(dialog, 5);
    await expect(dialog.locator(".review-group h4")).toHaveText(["Mara", "Captain Holt", "the crowd", "Vane"]);
    await expect(dialog.locator(".review-accept-all")).toContainText("1 same as · 1 new · 1 not a character");
    const vane = group(dialog, "Vane");
    await expect(vane.getByRole("radio", { checked: true })).toHaveCount(0);
    await button(dialog, "Accept all suggestions (3)").click();
    await expect(status(dialog, "Saved all 3 groups.")).toBeVisible();
    await expect(questions(dialog, 1)).toBeVisible();
    await expect(dialog.locator(".review-group h4")).toHaveText(["Vane"]);
    await expect(vane.getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /^Accept all suggestions/u })).toHaveCount(0);
    expect(sent()).toEqual(["POST /cast/candidates/*/resolve attach", "POST /cast/candidates/*/resolve attach", "POST /cast/candidates/*/resolve create",
      "POST /cast/non-character-rules the crowd", "POST /cast/candidates/*/review-decisions dismiss_identity"]);
    expect(campaign.nonCharacterRules).toEqual(["the crowd"]);
    expect(Object.values(characters).map(person => person.name)).toContain("Captain Holt");
    await button(dialog, "Back to characters").click();
    await expect(button(dialog, "Needs attention (1)")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test(`${host.name}: Accept all suggestions leaves a card whose answer was changed`, async ({ page }) => {
    const { dialog, sent, campaign, errors } = await start(page);
    await openReview(dialog, 5);
    const mara = group(dialog, "Mara"), other = mara.getByRole("radio", { name: "Not a character", exact: true });
    await other.check();
    await expect(dialog.locator(".review-accept-all")).toContainText("1 new · 1 not a character");
    await button(dialog, "Accept all suggestions (2)").click();
    await expect(status(dialog, "Saved 2 groups. 2 groups are left to answer.")).toBeVisible();
    await expect(questions(dialog, 3)).toBeVisible();
    await expect(dialog.locator(".review-group h4")).toHaveText(["Mara", "Vane"]);
    // Nothing was written for Mara, and the card still shows what was chosen.
    expect(sent()).toEqual(["POST /cast/candidates/*/resolve create", "POST /cast/non-character-rules the crowd", "POST /cast/candidates/*/review-decisions dismiss_identity"]);
    expect(campaign.nonCharacterRules).toEqual(["the crowd"]);
    await expect(other).toBeChecked();
    await expect(button(dialog, "Accept all suggestions (0)")).toBeDisabled();
    await mara.getByRole("radio", { name: "Same as Mara", exact: true }).check();
    await expect(button(dialog, "Accept all suggestions (1)")).toBeEnabled();
    expect(errors).toEqual([]);
  });

  test(`${host.name}: New character with a changed name opens its page and goes back to the review`, async ({ page }) => {
    const { dialog, sent, errors } = await start(page);
    await openReview(dialog, 5);
    await answer(dialog, "Captain Holt", "New character");
    const name = dialog.getByLabel("Name", { exact: true });
    await expect(name).toHaveValue("Captain Holt");
    await expect(dialog).toContainText("Role: Harbor captain");
    await name.fill("Ansel Holt");
    await button(dialog, "Create character").click();
    await expect(dialog.locator(".character-page h1")).toHaveText("Ansel Holt");
    await expect(section(dialog, "Identity")).toContainText("Harbor captain");
    expect(sent()).toEqual(["POST /cast/candidates/*/resolve create", "PATCH /cast/* Ansel Holt"]);
    await button(dialog, "Back to review").click();
    await expect(dialog.getByRole("heading", { name: "Needs attention", exact: true })).toBeFocused();
    await expect(questions(dialog, 4)).toBeVisible();
    await expect(group(dialog, "Captain Holt")).toHaveCount(0);
    await button(dialog, "Back to characters").click();
    await expect(button(dialog, "Ansel Holt")).toBeVisible();
    await expect(button(dialog, "Needs attention (4)")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test(`${host.name}: Not a character adds a phrase to the settings, where it can be removed`, async ({ page }) => {
    const { dialog, sent, errors } = await start(page);
    await openReview(dialog, 5);
    await answer(dialog, "the crowd", "Not a character");
    await expect(status(dialog, "Not a character: “the crowd”. Saved to the campaign's \"Not characters\" list.")).toBeVisible();
    await expect(questions(dialog, 4)).toBeVisible();
    await host.toSettings(page, dialog);
    const settings = settingsSection(page);
    await expect(settings.getByRole("listitem")).toHaveText([/the crowd/u]);
    await button(settings, "Remove “the crowd”").click();
    await expect(status(settings, "“the crowd” can be suggested again.")).toBeVisible();
    await expect(settings.getByRole("listitem")).toHaveCount(0);
    expect(sent()).toEqual(["POST /cast/non-character-rules the crowd", "POST /cast/candidates/*/review-decisions dismiss_identity", "POST /cast/non-character-rules/remove the crowd"]);
    // The answer also dismissed the passage, so it does not come back with the phrase removed.
    await host.fromSettings(page); await openPanel(page);
    await openReview(dialog, 4);
    await expect(group(dialog, "the crowd")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`${host.name}: the settings save during a generation, because they apply to later turns`, async ({ page }) => {
    const { dialog, sent, errors, setGenerationPending } = await start(page);
    await openReview(dialog, 5);
    await answer(dialog, "the crowd", "Not a character");
    await expect(status(dialog, "Not a character: “the crowd”. Saved to the campaign's \"Not characters\" list.")).toBeVisible();
    await host.toSettings(page, dialog);
    const settings = settingsSection(page);
    await expect(settings.getByRole("listitem")).toHaveText([/the crowd/u]);
    setGenerationPending(true);
    await button(settings, "Remove “the crowd”").click();
    await expect(status(settings, "“the crowd” can be suggested again.")).toBeVisible();
    await expect(settings.getByRole("listitem")).toHaveCount(0);
    await settings.getByRole("radio", { name: "Always ask", exact: true }).check();
    await expect(status(settings, "Character matching saved. It applies to turns from now on.")).toBeVisible();
    await expect(settings).not.toContainText(LOCK);
    expect(sent()).toEqual(["POST /cast/non-character-rules the crowd", "POST /cast/candidates/*/review-decisions dismiss_identity", "POST /cast/non-character-rules/remove the crowd", "PATCH strict"]);
    // Both are stored: a fresh read of the settings shows them.
    await host.fromSettings(page); await openPanel(page);
    await host.toSettings(page, dialog);
    await expect(settingsSection(page).getByRole("radio", { name: "Always ask", exact: true })).toBeChecked();
    await expect(settingsSection(page).getByRole("listitem")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`${host.name}: a Learned alias is removed on the character's page`, async ({ page }) => {
    const { dialog, sent, errors } = await start(page);
    await openCard(dialog, "discovered");
    const identity = section(dialog, "Identity"), learned = identity.locator("[data-learned-alias]");
    await expect(learned).toContainText(["the gatekeeper"]);
    await expect(learned).toContainText(["Learned from turn 1"]);
    await button(identity, "Remove “the gatekeeper”").click();
    await expect(status(identity, "“the gatekeeper” was removed. It affects future turns only.")).toBeVisible();
    await expect(learned).toHaveCount(0);
    expect(sent()).toEqual(["POST /cast/*/forget-alias the gatekeeper"]);
    await button(dialog, "Back to characters").click();
    await openCard(dialog, "discovered");
    await expect(identity).toBeVisible();
    await expect(learned).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`${host.name}: a generation that starts during the review turns the answers off until it ends`, async ({ page }) => {
    const { dialog, sent, setGenerationPending, errors } = await start(page);
    await openReview(dialog, 5);
    const accept = button(group(dialog, "Mara"), "Accept"), all = button(dialog, "Accept all suggestions (3)");
    await expect(accept).toBeEnabled();
    // The review does not poll: the answer that is tried finds the generation.
    setGenerationPending(true);
    await accept.click();
    await expect(status(dialog, LOCK)).toHaveCount(1);
    await expect(all).toBeDisabled();
    for (const name of ["Mara", "Captain Holt", "the crowd", "Vane"]) {
      const card = group(dialog, name);
      await expect(card.getByRole("radio", { disabled: true })).toHaveCount(3);
      for (const control of [button(card, "Accept"), button(card, "Dismiss"), card.getByRole("combobox", { name: "Existing character", exact: true })]) await expect(control).toBeDisabled();
    }
    await expect(questions(dialog, 5)).toBeVisible();
    setGenerationPending(false);
    await button(dialog, "Check again").click();
    await expect(all).toBeEnabled();
    await expect(dialog).not.toContainText(LOCK);
    expect(sent()).toEqual([]);
    await accept.click();
    await expect(status(dialog, "Saved “Mara” as Mara.")).toBeVisible();
    await expect(questions(dialog, 3)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test(`${host.name}: the review is answered with the keyboard only`, async ({ page }) => {
    const { writes, errors } = await load(page);
    const dialog = page.locator("#campaignCastDialog"), press = async (target: Locator) => { await tabTo(page, target); await page.keyboard.press("Enter"); };
    await press(host.characters(page));
    await press(button(dialog, "Needs attention (5)"));
    await expect(questions(dialog, 5)).toBeVisible();
    // Focus goes to the next group, then to the list heading.
    await press(button(group(dialog, "Mara"), "Accept"));
    await expect(group(dialog, "Captain Holt").getByRole("heading", { name: "Captain Holt", exact: true })).toBeFocused();
    await press(button(dialog, "Accept all suggestions (2)"));
    await expect(questions(dialog, 1)).toBeFocused();
    // The ambiguous group has no answer until one is chosen.
    const vane = group(dialog, "Vane"), same = vane.getByRole("radio", { name: "Same as Aldous Vane", exact: true });
    await tabTo(page, same); await page.keyboard.press("Space");
    await expect(same).toBeChecked();
    await press(button(vane, "Accept"));
    await expect(status(dialog, "Saved “Vane” as Aldous Vane.")).toBeVisible();
    await expect(questions(dialog, 0)).toBeFocused();
    expect(writes.at(-1)!.body).toMatchObject({ action: "attach", characterId: vanes.aldous });
    expect(errors).toEqual([]);
  });

  for (const theme of host.themes) for (const width of [1366, 390]) test(`${host.name}: add, matches and review fit with full-size controls at ${width}px${theme ? ` in the ${theme} theme` : ""}`, nightlyWhen(theme !== host.themes[0]), async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    if (theme) await page.emulateMedia({ colorScheme: theme });
    const { dialog, campaign, errors } = await start(page);
    const shoot = async (name: string, shown: Locator) => {
      expect(await fits(shown)).toBe(true);
      for (const control of await shown.locator("button:visible, select:visible, input:not([type=radio], [type=checkbox]):visible, .cast-choice, .character-settings-choice").all())
        // A Web Awesome field draws its frame around the input.
        expect(await control.evaluate(node => (node.closest('[part~="base"]') ?? node.closest('[part~="combobox"]') ?? node).getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      await mkdir(screenshotRoot, { recursive: true });
      await captureEvidence(page, { path: resolve(screenshotRoot, `${host.name}-${name}-${width}${theme ? `-${theme}` : ""}.png`) });
    };
    await button(dialog, "Add character").click();
    await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
    expect(await ringCoversLabel(dialog.getByLabel("Name", { exact: true }))).toBe(false);
    await shoot("add", dialog);
    await button(dialog, "Back to characters").click();
    await button(dialog, "Matched automatically").click();
    await expect(dialog.locator(".match-row")).toHaveCount(2);
    await shoot("feed", dialog);
    await button(dialog, "Back to characters").click();
    await openReview(dialog, 5);
    // Tall enough to show every group in one picture.
    await page.setViewportSize({ width, height: 2800 });
    await shoot("groups", dialog);
    await page.setViewportSize({ width, height: 900 });
    await answer(dialog, "Captain Holt", "New character");
    await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
    expect(await ringCoversLabel(dialog.getByLabel("Name", { exact: true }))).toBe(false);
    await shoot("create", dialog);
    if (host.ownSettings) {
      campaign.nonCharacterRules = ["the crowd", "some guards"];
      await host.toSettings(page, dialog);
      const settings = settingsSection(page);
      await expect(settings.getByRole("button", { name: /^Remove/u })).toHaveCount(2);
      await settings.scrollIntoViewIfNeeded();
      await shoot("settings", settings);
    }
    expect(errors).toEqual([]);
  });

  test(`${host.name}: the groups and the feed work at native 200 percent zoom`, async ({}, info) => {
    const context = await zoomContext(info, "matching-native-zoom-");
    try {
      const page = context.pages()[0] ?? await context.newPage();
      const { errors } = await load(page);
      await setZoom(context, page, host.origin);
      const dialog = await openPanel(page);
      await openReview(dialog, 5);
      expect(await fits(dialog)).toBe(true);
      await captureViewport(context, page, screenshotRoot, `${host.name}-groups-native-zoom-200`);
      const accept = button(group(dialog, "Mara"), "Accept");
      await tabTo(page, accept); await expect(accept).toBeInViewport({ ratio: 1 });
      await captureViewport(context, page, screenshotRoot, `${host.name}-groups-answer-native-zoom-200`);
      await page.keyboard.press("Enter");
      await expect(status(dialog, "Saved “Mara” as Mara.")).toBeVisible();
      await button(dialog, "Back to characters").click();
      await button(dialog, "Matched automatically").click();
      const undo = button(group(dialog, "“Aldous” is Aldous Vane"), "Not this person");
      await expect(undo).toBeEnabled();
      await tabTo(page, undo); await expect(undo).toBeInViewport({ ratio: 1 });
      expect(await fits(dialog)).toBe(true);
      await captureViewport(context, page, screenshotRoot, `${host.name}-feed-native-zoom-200`);
      await page.keyboard.press("Enter");
      await expect(status(dialog, "Undone. The passage is back in Needs attention.")).toBeVisible();
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });
}
