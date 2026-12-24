import { expect, test, type Page } from "@playwright/test";
import { campaignId, fixture } from "./helpers/web-next-sheet-fixture.js";
import { captureEvidence } from "./helpers/evidence.js";
import { webNextStory } from "./helpers/web-next-story.js";

/** Opens Mara's page in the shared Characters panel from web-next's story header. */
async function openMara(page: Page) {
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}/app/story/${campaignId}`);
  await expect(page.locator(webNextStory.characters)).toBeEnabled();
  await page.locator(webNextStory.characters).click();
  const dialog = page.locator("dialog.cast-dialog");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
  return { dialog, identity: dialog.locator('.character-page-section[data-section="Identity"]') };
}

for (const width of [1280, 390]) test(`Web-Next character page saves and undoes a Name edit at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, false, true);
  const { dialog, identity } = await openMara(page);
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByLabel("Name", { exact: true }).fill("Marin");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Name.");
  expect(api.writes.at(-1)).toMatchObject({ name: "Marin" });
  await captureEvidence(page, { path: info.outputPath(`web-next-sheet-${width}.png`) });
  await identity.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Undone.");
  expect(api.writes.at(-1)).toMatchObject({ name: "Mara" });
  await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
});

test("Web-Next keeps a section draft and focus during a tracking refresh, and asks before leaving it", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 }); await page.clock.install();
  const api = await fixture(page, false, true);
  const { dialog, identity } = await openMara(page);
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  const input = identity.getByLabel("Name", { exact: true }); await input.fill("Draft Mara");
  const refreshed = page.waitForResponse(response => response.url().includes("/cast/workspace-status") && response.request().method() === "GET");
  api.advanceRevision(); await page.clock.fastForward(5_000); expect((await (await refreshed).json()).revision).toBe(1);
  await expect(input).toHaveValue("Draft Mara"); await expect(input).toBeFocused();
  await captureEvidence(page, { path: info.outputPath("web-next-preserved-sheet-draft.png") });
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  const decision = identity.getByRole("alertdialog");
  await expect(decision).toContainText("Discard unsaved changes to Identity?");
  await decision.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(input).toHaveValue("Draft Mara");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
});
