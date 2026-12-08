import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { captureEvidence } from "./helpers/evidence.js";

const evidence = "test-results/sdd-evidence/legacy-ui-2026-10-03/evidence/T09";
const fix1Evidence = "test-results/sdd-evidence/legacy-ui-2026-10-03/evidence/T09-fix1";
const fix1EvidenceRun = process.env.T09_FIX1_EVIDENCE_RUN ?? "local";
const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;

async function openReader(page: Page, autoSubmitTurnChoices: boolean) {
  const fixture = legacyUiFixture({ turnCount: 6, worldCount: 1, campaignCount: 1 });
  const user = fixture.session.user as { settings: Record<string, unknown> };
  user.settings.autoSubmitTurnChoices = autoSubmitTurnChoices;
  const api = await installLegacyUiFixture(page, fixture);
  await loadStoryDocument(page, fixture.campaignId);
  await expect(page.locator("#storySyncStatus")).toContainText(/Story synced/u);
  await expect(page.locator("[data-story-reader-toolbar]")).toBeVisible({ timeout: 4000 });
  return { api, fixture };
}

async function loadStoryDocument(page: Page, campaignId: string) {
  const html = (await readFile("apps/web/public/story.html", "utf8"))
    .replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`${origin}/story/${campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${origin}/story/${campaignId}`);
}

async function expectSelectedSceneBelowReaderToolbar(page: Page, turnNumber: number) {
  await expect.poll(() => page.evaluate(async (selectedTurn) => {
    const measure = () => {
      const toolbar = document.querySelector("[data-story-reader-toolbar]");
      const scene = document.querySelector(`#scene-${selectedTurn}`);
      const summary = document.querySelector(`#scene-${selectedTurn} .previous-action-disclosure summary`);
      if (!toolbar || !(scene instanceof HTMLElement) || !summary) return null;
      const sceneTop = scene.getBoundingClientRect().top;
      const toolbarBottom = toolbar.getBoundingClientRect().bottom;
      return {
        gap: summary.getBoundingClientRect().top - toolbarBottom,
        sceneTop,
        targetTop: Number.parseFloat(getComputedStyle(scene).scrollMarginTop)
          + (Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0),
        toolbarBottom,
        scrollY: window.scrollY
      };
    };

    let previous = measure();
    if (!previous) return null;
    for (let frame = 0; frame < 4; frame += 1) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const current = measure();
      if (!current) return null;
      const aligned = Math.abs(current.sceneTop - current.targetTop) <= 3;
      const unobscured = current.gap >= 8;
      const stable = Math.abs(current.sceneTop - previous.sceneTop) <= 0.5
        && Math.abs(current.toolbarBottom - previous.toolbarBottom) <= 0.5
        && Math.abs(current.scrollY - previous.scrollY) <= 0.5;
      if (!aligned || !unobscured || !stable) return { ...current, aligned, unobscured, stable, viewportWidth: innerWidth };
      previous = current;
    }
    return { ...previous, aligned: true, unobscured: true, stable: true, viewportWidth: innerWidth };
  }, turnNumber), { message: `Turn ${turnNumber} is aligned and unobscured for four frames`, timeout: 8_000 }).toMatchObject({ aligned: true, unobscured: true, stable: true });
}

test("previous_next_do_not_submit", async ({ page }) => {
  const { api } = await openReader(page, false);
  const toolbar = page.locator("[data-story-reader-toolbar]");

  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 5 of 6");
  await toolbar.getByRole("button", { name: "Next turn" }).click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 6 of 6");
  await toolbar.getByRole("button", { name: "History" }).click();
  await expect(page.locator("#turnHistoryDialog")).toHaveAttribute("open", "");
  await page.locator("#btnTurnHistoryDone").click();

  expect(api.writes.filter(write => write.method === "POST")).toEqual([]);
});

test("next_advances_from_an_older_history_turn", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 100, worldCount: 1, campaignCount: 1 });
  const api = await installLegacyUiFixture(page, fixture);
  await page.route(`**/api/v1/campaigns/${fixture.campaignId}/reader/turns/*`, async route => {
    const turnNumber = Number(new URL(route.request().url()).pathname.split("/").at(-1));
    await route.fulfill({ json: { campaignId: fixture.campaignId, turn: fixture.turns[turnNumber - 1] } });
  });
  await loadStoryDocument(page, fixture.campaignId);
  const toolbar = page.locator("[data-story-reader-toolbar]");
  await toolbar.getByRole("button", { name: "History" }).click();
  await page.locator("#turnHistoryJumpNumber").fill("49");
  await page.locator("#btnTurnHistoryJumpExact").click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 49 of 100");
  for (const turnNumber of [50, 51, 52]) {
    await toolbar.getByRole("button", { name: "Next turn" }).click();
    await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText(`Turn ${turnNumber} of 100`);
    await expect(page.locator(`#scene-${turnNumber}`)).toBeVisible();
  }
  await captureEvidence(page, { path: "test-results/legacy-next-history-turn.png", fullPage: false });
  await toolbar.getByRole("button", { name: "Jump to latest" }).click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 100 of 100");
  expect(api.writes.filter(write => write.method === "POST")).toEqual([]);
});

test("previous_steps_back_from_an_older_history_turn", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 100, worldCount: 1, campaignCount: 1 });
  const api = await installLegacyUiFixture(page, fixture);
  await page.route(`**/api/v1/campaigns/${fixture.campaignId}/reader/turns/*`, async route => {
    const turnNumber = Number(new URL(route.request().url()).pathname.split("/").at(-1));
    await route.fulfill({ json: { campaignId: fixture.campaignId, turn: fixture.turns[turnNumber - 1] } });
  });
  await loadStoryDocument(page, fixture.campaignId);
  const toolbar = page.locator("[data-story-reader-toolbar]");
  await toolbar.getByRole("button", { name: "History" }).click();
  await page.locator("#turnHistoryJumpNumber").fill("3");
  await page.locator("#btnTurnHistoryJumpExact").click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 3 of 100");
  const previous = toolbar.getByRole("button", { name: "Previous turn" });
  for (const turnNumber of [2, 1]) {
    await previous.click();
    await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText(`Turn ${turnNumber} of 100`);
    await expect(page.locator(`#scene-${turnNumber}`)).toBeVisible();
  }
  await expect(previous).toBeDisabled();
  await toolbar.getByRole("button", { name: "Jump to latest" }).click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 100 of 100");
  expect(api.writes.filter(write => write.method === "POST")).toEqual([]);
});

test("boundary_buttons_are_disabled", async ({ page }) => {
  await openReader(page, false);
  const toolbar = page.locator("[data-story-reader-toolbar]");

  await expect(toolbar.getByRole("button", { name: "Next turn" })).toBeDisabled();
  await expect(toolbar.getByRole("button", { name: "Next turn" })).toHaveAttribute("title", "You are already at the latest turn.");
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 1 of 6");
  await expect(toolbar.getByRole("button", { name: "Previous turn" })).toBeDisabled();
});

test("jump_latest_preserves_draft", async ({ page }) => {
  const { api } = await openReader(page, false);
  const toolbar = page.locator("[data-story-reader-toolbar]");
  const action = page.locator("#freeAction");
  await action.fill("Keep this reading draft.");
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await toolbar.getByRole("button", { name: "Jump to latest" }).click();

  await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 6 of 6");
  await expect(action).toHaveValue("Keep this reading draft.");
  expect(api.writes.filter(write => write.method === "POST")).toEqual([]);
});

test("more_retains_replacement_guards", async ({ page }) => {
  const { api } = await openReader(page, false);
  const more = page.locator("[data-story-more]");
  const toggle = more.locator("summary");

  await expect(more.locator("#btnUndo")).toBeHidden();
  await toggle.click();
  await expect(more.locator("#btnUndo")).toBeEnabled();
  await expect(more.locator("#btnRetry")).toBeEnabled();
  const confirmations: string[] = [];
  page.on("dialog", async dialog => {
    confirmations.push(dialog.message());
    await dialog.dismiss();
  });
  await more.locator("#btnUndo").click();
  await expect.poll(() => confirmations.length).toBe(1);
  expect(confirmations[0]).toMatch(/Undo the last turn/u);
  await more.locator("#btnRetry").click();
  await expect(page.locator("#retryPromptDialog")).toHaveAttribute("open", "");
  await page.locator("#btnRetryPromptCancel").click();
  expect(api.writes.filter(write => write.method === "POST")).toEqual([]);
  await page.locator("[data-story-reader-toolbar]").getByRole("button", { name: "Previous turn" }).click();
  await expect(more.locator("#btnUndo")).toBeDisabled();
  await expect(more.locator("#btnRetry")).toBeDisabled();
});

test("choice_mode_label_matches_preference", async ({ page }) => {
  const { api, fixture } = await openReader(page, true);
  const choice = page.locator("#choiceArea .choice").first();
  await expect(choice).toHaveAccessibleName(/Choose and continue/u);
  await choice.click();
  await expect.poll(() => api.writes.filter(write => write.method === "POST").length).toBe(1);
  const choiceSubmission = api.writes.find(write => write.method === "POST");
  expect(choiceSubmission?.path).toMatch(/\/generations$/u);
  expect(choiceSubmission?.body).toMatchObject({ action: "Inspect the ticket window" });

  (fixture.session.user as { settings: Record<string, unknown> }).settings.autoSubmitTurnChoices = false;
  await loadStoryDocument(page, fixture.campaignId);
  await expect(page.locator("#choiceArea .choice").first()).toHaveAccessibleName(/Add to draft/u);
  const action = page.locator("#freeAction");
  await action.fill("My added detail.");
  await page.locator("#choiceArea .choice").first().click();
  await expect(action).toHaveValue(/My added detail\.[\s\S]*Inspect the ticket window/u);
  await expect.poll(() => api.writes.filter(write => write.method === "POST").length).toBe(1);
});

test("keyboard_focus_not_obscured_at_desktop_and_200_percent_zoom", async ({ page }) => {
  // A 640x400 CSS viewport is the effective layout area of a 1280x800 desktop at 200% browser zoom.
  await page.setViewportSize({ width: 640, height: 400 });
  await openReader(page, false);
  const toolbar = page.locator("[data-story-reader-toolbar]");
  await toolbar.getByRole("button", { name: "Previous turn" }).click();
  await toolbar.getByRole("button", { name: "Previous turn" }).focus();
  await page.keyboard.press("Tab");
  const geometry = await toolbar.evaluate((element) => {
    const toolbarBounds = element.getBoundingClientRect();
    const focusedBounds = document.activeElement?.getBoundingClientRect();
    return {
      toolbarTop: toolbarBounds.top,
      toolbarBottom: toolbarBounds.bottom,
      focusTop: focusedBounds?.top ?? -1,
      focusBottom: focusedBounds?.bottom ?? -1,
      viewportHeight: window.innerHeight,
      focused: document.activeElement?.getAttribute("aria-label"),
      visible: Boolean(document.activeElement?.getBoundingClientRect().width)
    };
  });
  expect(geometry.focused).toBe("Next turn");
  expect(geometry.visible).toBe(true);
  expect(geometry.focusTop).toBeGreaterThanOrEqual(geometry.toolbarTop);
  expect(geometry.focusBottom).toBeLessThanOrEqual(geometry.toolbarBottom);
  expect(geometry.focusBottom).toBeLessThanOrEqual(geometry.viewportHeight);
  for (const name of ["Previous turn", "Next turn", "History", "Jump to latest"]) {
    await expect(toolbar.getByRole("button", { name })).toBeVisible();
  }
  await captureEvidence(page, { path: `${evidence}/reader-200-percent-640x400.png`, fullPage: false });
});

test("long_scene_reader_toolbar_stays_available_without_scrolling_to_composer", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { fixture } = await openReader(page, false);
  const finalTurn = fixture.turns.at(-1)!;
  finalTurn.narration = Array.from({ length: 36 }, (_, index) => `Paragraph ${index + 1}: ${"The station clock moved while the rain softened against the roof. ".repeat(5)}`).join("\n\n");
  await loadStoryDocument(page, fixture.campaignId);
  await expect(page.locator("#scene-6 .narration")).toBeVisible();
  const previousAction = page.locator("#scene-6 .previous-action-disclosure");
  await expect(previousAction.locator("summary")).toHaveText("Previous action · Turn 6");
  await expect(previousAction.locator(".action-tag")).toBeHidden();
  await previousAction.locator("summary").click();
  await expect(previousAction.locator(".action-tag")).toBeVisible();
  const toolbar = page.locator("[data-story-reader-toolbar]");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
  await expect(toolbar).toBeInViewport();
  const toolbarBounds = await toolbar.boundingBox();
  const headerBounds = await page.locator(".universal-nav").boundingBox();
  expect(toolbarBounds?.y).toBeGreaterThanOrEqual((headerBounds?.height ?? 0) - 1);
  await captureEvidence(page, { path: `${evidence}/long-scene-reader-1280x800.png`, fullPage: false });
});

test("settled_navigation_keeps_each_long_scene_anchor_below_both_sticky_layers", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 6, worldCount: 1, campaignCount: 1 });
  for (const turn of fixture.turns) {
    turn.narration = Array.from({ length: 36 }, (_, index) => `Paragraph ${index + 1}: ${"The station clock moved while the rain softened against the roof. ".repeat(5)}`).join("\n\n");
  }
  const api = await installLegacyUiFixture(page, fixture);
  await loadStoryDocument(page, fixture.campaignId);
  await expect(page.locator("#storySyncStatus")).toHaveText("Story synced");
  await expectSelectedSceneBelowReaderToolbar(page, 6);
  const action = page.locator("#freeAction");
  await action.fill("Keep this draft while moving between long scenes.");

  for (const viewport of [{ width: 1280, height: 800 }, { width: 640, height: 400 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const toolbar = page.locator("[data-story-reader-toolbar]");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
    await toolbar.getByRole("button", { name: "Previous turn" }).click();
    await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 5 of 6");
    await expectSelectedSceneBelowReaderToolbar(page, 5);

    await toolbar.getByRole("button", { name: "Next turn" }).click();
    await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 6 of 6");
    await expectSelectedSceneBelowReaderToolbar(page, 6);

    await toolbar.getByRole("button", { name: "Previous turn" }).click();
    await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 5 of 6");
    await expectSelectedSceneBelowReaderToolbar(page, 5);

    await toolbar.getByRole("button", { name: "Jump to latest" }).click();
    await expect(toolbar.locator("[data-reader-turn-count]")).toHaveText("Turn 6 of 6");
    await expectSelectedSceneBelowReaderToolbar(page, 6);
    await captureEvidence(page, { path: `${fix1Evidence}/long-scene-anchor-${fix1EvidenceRun}-${viewport.width}x${viewport.height}.png`, fullPage: false });

    // Native paging must not skip text hidden underneath the sticky bars.
    const start = await page.evaluate(() => ({
      y: window.scrollY,
      readableHeight: window.innerHeight - document.querySelector("[data-story-reader-toolbar]")!.getBoundingClientRect().bottom
    }));
    for (const key of ["PageDown", "PageDown", "PageUp", "PageUp"]) {
      const before = await page.evaluate(() => window.scrollY);
      await page.keyboard.press(key);
      await page.waitForFunction(async previous => {
        let last = window.scrollY;
        let stable = 0;
        for (let frame = 0; frame < 120; frame += 1) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          const current = window.scrollY;
          stable = Math.abs(current - last) < 0.5 && Math.abs(current - previous) > 1 ? stable + 1 : 0;
          if (stable >= 4) return true;
          last = current;
        }
        return false;
      }, before);
      const distance = await page.evaluate(previous => window.scrollY - previous, before);
      expect(key === "PageDown" ? distance : -distance).toBeGreaterThan(0);
      expect(Math.abs(distance)).toBeLessThanOrEqual(start.readableHeight);
    }
    expect(Math.abs(await page.evaluate(() => window.scrollY) - start.y)).toBeLessThanOrEqual(2);
  }

  await expect(action).toHaveValue("Keep this draft while moving between long scenes.");
  expect(api.writes.filter(write => write.method === "POST")).toEqual([]);
});
