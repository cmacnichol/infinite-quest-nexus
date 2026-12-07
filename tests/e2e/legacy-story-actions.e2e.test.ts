import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;

async function openStory(page: Page, fixture = legacyUiFixture({ turnCount: 5, worldCount: 1, campaignCount: 1 }), prepare = async () => {}) {
  const { writes } = await installLegacyUiFixture(page, fixture);
  await prepare();
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route("**/story/*", route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${origin}/story/${fixture.campaignId}`);
  await expect(page.locator("#storySyncStatus")).toHaveText("Story synced");
  // The page ignores the keyboard and its action buttons while it is busy.
  await expect(page.locator("#busyPill")).toHaveText("Ready");
  return { fixture, writes, submissions: () => writes.filter(write => write.path.endsWith("/generations")) };
}

for (const [choice, path] of [["Create separate campaign", "branch"], ["Reset this campaign", "rewind"]] as const) {
  test(`${choice} uses the turn selected in History`, async ({ page }) => {
    const { fixture, writes } = await openStory(page);
    await page.locator("#btnReaderHistory").click();
    await page.locator("#turnHistoryModalList .history-entry", { hasText: "Turn 3" }).locator("button.history-card").click();
    await page.locator("#btnTurnHistoryBranch").click();
    await expect(page.locator("#branchStoryMessage")).toContainText("You selected Turn 3 (of 5).");
    await page.locator("#branchStoryDialog").getByRole("button", { name: choice }).click();
    await expect.poll(() => writes.filter(write => /\/(branch|rewind)$/u.test(write.path))).toEqual([
      { method: "POST", path: `/api/v1/campaigns/${fixture.campaignId}/${path}`, body: { targetTurnNumber: 3 } }
    ]);
  });
}

test("the latest turn shows its campaign turn number and cannot be branched from", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 60, worldCount: 1, campaignCount: 1 });
  fixture.turns[58]!.inputMode = "scene";
  await openStory(page, fixture);
  await expect(page.locator(".turn-meta .pill", { hasText: "Turn" })).toHaveText(["Turn 60"]);
  await page.locator("#btnReaderHistory").click();
  const entry = (turn: number) => page.locator("#turnHistoryModalList .history-entry", { hasText: `Turn ${turn}` }).locator("button.history-card");
  await expect(entry(59).locator(".turn-input-mode-pill")).toHaveText("Scene direction");
  await expect(entry(60).locator(".turn-input-mode-pill")).toHaveText("Action");
  await entry(59).click();
  await expect(page.locator("#btnTurnHistoryBranch")).toBeVisible();
  await entry(60).click();
  await expect(entry(60)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#btnTurnHistoryBranch")).toBeHidden();
});

test.describe("segment illustrations", () => {
  async function openIllustrated(page: Page, sourcePolicy?: string) {
    const fixture = legacyUiFixture({ turnCount: 2, worldCount: 1, campaignCount: 1 });
    const base = quietLeafApiPayloads({ illustration: "enabled" });
    const segments = fixture.turns.map((turn, index) => ({
      ...base.illustrationSegments.segments[0]!, id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${index}`, turnId: turn.id, ordinal: 0, text: turn.narration,
      variants: [0, 1].map(variantIndex => ({
        ...base.illustrationSegments.segments[0]!.variants[0]!, variantIndex, prompt: `Prompt ${variantIndex}`, url: `/ui-test/turn-${index + 1}-${variantIndex}.png`
      }))
    }));
    const { writes } = await openStory(page, fixture, async () => {
      await page.route("**/illustration-config", route => route.fulfill({ json: { ...base.illustrationConfig, ...(sourcePolicy ? { sourcePolicy } : {}) } }));
      await page.route("**/campaigns/*/illustration-segments", route => route.fulfill({ json: { ...base.illustrationSegments, segments } }));
    });
    await expect(page.locator(".narration", { hasText: "scene 2" }).first()).toBeVisible();
    return { segments, writes };
  }

  test("the current turn replaces the image on show and an earlier turn offers only a rebuild", async ({ page }) => {
    const { segments, writes } = await openIllustrated(page);
    const image = page.locator(".segment-illustration-card img:visible");
    await expect(image).toHaveAttribute("src", "/ui-test/turn-2-0.png");
    await page.getByRole("button", { name: "Next illustration" }).click();
    await expect(image).toHaveAttribute("src", "/ui-test/turn-2-1.png");
    await page.getByRole("button", { name: "Regenerate only this image" }).click();
    await expect.poll(() => writes).toEqual([
      { method: "POST", path: `/api/v1/illustration-segments/${segments[1]!.id}/images`, body: { prompt: "Prompt 1", variantIndex: 1 } }
    ]);
    await page.locator("#btnPrev").click();
    await expect(page.locator(".narration", { hasText: "scene 1" }).first()).toBeVisible();
    await expect(image).toHaveAttribute("src", "/ui-test/turn-1-0.png");
    await expect(page.locator(".segment-image-controls")).toHaveCount(0);
    await page.getByRole("button", { name: "Rebuild this past turn" }).click();
    await expect.poll(() => writes.slice(1)).toEqual([
      { method: "POST", path: `/api/v1/turns/${segments[0]!.turnId}/illustration-segments`, body: { mode: "rebuild", idempotencyKey: expect.any(String) } }
    ]);
  });

  test("the printable copy includes each turn's image", async ({ page, context }) => {
    await context.addInitScript(() => { window.print = () => {}; });
    await openIllustrated(page);
    await page.locator('[aria-controls="storyExportMenu"]').click();
    const opening = page.waitForEvent("popup");
    await page.locator("#btnExportPdf").click();
    const images = (await opening).locator("section.turn img");
    await expect(images).toHaveCount(2);
    for (const turn of [1, 2]) await expect(images.nth(turn - 1)).toHaveAttribute("src", `/ui-test/turn-${turn}-0.png`);
  });

  test("stored images stay hidden while illustrations are off", async ({ page }) => {
    await openIllustrated(page, "off");
    await expect(page.locator(".segment-illustration-card")).toHaveCount(0);
  });
});

test("Shift+Enter adds a line and Enter submits the action", async ({ page }) => {
  const { submissions } = await openStory(page);
  const action = page.locator("#freeAction");
  await action.press("Enter");
  await expect(page.locator(".toast", { hasText: "Enter an action first." })).toBeVisible();
  await action.fill("Open the door.");
  await action.press("Shift+Enter");
  await action.pressSequentially("Then wait.");
  await expect(action).toHaveValue("Open the door.\nThen wait.");
  expect(submissions()).toEqual([]);
  await action.press("Enter");
  await expect.poll(() => submissions().map(write => (write.body as { action: string }).action)).toEqual(["Open the door.\nThen wait."]);
});

test("Edit State leaves out game data in a Storyteller campaign", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 2, worldCount: 1, campaignCount: 1 });
  fixture.syncStatus.campaign = { ...(fixture.syncStatus.campaign as object), turnControlStyle: "flexible_scene" };
  await openStory(page, fixture);
  await page.locator("#btnOpenEditState").evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator("#editStateTabOverview")).toBeVisible();
  await expect(page.locator("#editStateGameDataNote")).toBeVisible();
  await expect(page.locator("#editStateTabTrackers")).toBeHidden();
});

test("Current World Setup names the campaign's character", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 2, worldCount: 1, campaignCount: 1 });
  fixture.syncStatus.playerConfig = { ...(fixture.syncStatus.playerConfig as object), selectedCharacterName: "Mara Vale" };
  await openStory(page, fixture);
  await page.locator("#btnOpenWorldSetup").evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator("#worldSetupDialog")).toBeVisible();
  await expect(page.locator("#setupCharacter")).toContainText("Mara Vale");
});

test("Escape or a click elsewhere closes an open menu", async ({ page }) => {
  await openStory(page);
  const trigger = page.locator('[aria-controls="storyExportMenu"]');
  await trigger.click();
  await expect(page.locator("#storyExportMenu")).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#storyExportMenu")).toBeHidden();
  await trigger.click();
  await expect(page.locator("#storyExportMenu")).toBeVisible();
  await page.mouse.click(5, 600);
  await expect(page.locator("#storyExportMenu")).toBeHidden();
});

test("a new campaign starts its first turn, but not again after that turn failed, and has no history to act on", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 0, worldCount: 1, campaignCount: 1 });
  const started = await openStory(page, fixture);
  const background = page.getByRole("dialog", { name: "Background Story" });
  await background.getByRole("button", { name: "OK" }).click();
  await expect.poll(() => started.submissions().map(write => write.body)).toEqual([expect.objectContaining({ action: "Survey the empty platform.", inputModeSource: "opening_action" })]);

  Object.assign(fixture.syncStatus, { generationRecovery: {
    id: "55555555-5555-4555-8555-555555555555", campaignId: fixture.campaignId, expectedTurnNumber: 1, action: "Look along the empty platform.",
    requestedInputMode: "action", resolvedInputMode: "action", inputModeSource: "opening_action", operationKind: "append", replacementTurnId: null,
    attempts: 1, resultTurnId: null, errorCode: "generation_failed", errorMessage: "Generation could not be completed.", status: "failed",
    createdAt: "2026-09-18T00:00:00.000Z", updatedAt: "2026-09-18T00:00:00.000Z", partialNarration: null
  } });
  await page.reload();
  await expect(page.locator("#generationRecoveryPanel")).toBeVisible();
  await expect(page.locator("#storySyncStatus")).toHaveText("Story synced");
  await page.waitForTimeout(1_000);
  await expect(background).toBeHidden();
  expect(started.submissions()).toHaveLength(1);

  await page.locator("#btnReaderHistory").click();
  await expect(page.locator("#turnHistoryDialog")).toBeVisible();
  for (const id of ["Inspect", "Jump"]) await expect(page.locator(`#btnTurnHistory${id}`)).toBeDisabled();
  await expect(page.locator("#btnTurnHistoryBranch")).toBeHidden();
});
