import { expect, test } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { captureEvidence } from "./helpers/evidence.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;

test("Prompt Library confirms campaign resets and accepts longer writer instructions", async ({ page }) => {
  const writes: unknown[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const template = { ...PROMPT_TEMPLATE_CATALOG.story_system, effectiveSource: "application", effectiveContent: "Saved application instructions." };
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let body: unknown = {};
    if (path === "/api/v1/session") body = { user: { id: "66666666-6666-4666-8666-666666666666", displayName: "Fixture", settings: {} }, authentication: "deferred" };
    if (path === "/api/v1/worlds") body = { worlds: [] };
    if (path === "/api/v1/campaigns") body = { campaigns: [] };
    if (path === "/api/v1/providers") body = { providers: [] };
    if (path === "/api/v1/prompt-library") body = { templates: [template] };
    if (path === "/api/v1/prompt-library/overrides") {
      writes.push(request.postDataJSON());
      body = { library: { templates: [template] } };
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto(`${origin}/app/settings?section=prompts`);
  await expect(page.getByRole("heading", { name: "Story writer", exact: true })).toBeVisible();
  const content = page.getByRole("textbox", { name: "Instructions" }), status = page.locator(".prompt-editor-status"), question = page.locator("dialog.confirm-action");
  await expect(content).toHaveAttribute("maxlength", "64000");
  await content.fill("a".repeat(64_000));
  // A long text scrolls inside its field, and leaves no gap before the buttons.
  await expect.poll(() => page.locator(".prompt-editor-form wa-textarea").evaluate(field => field.getBoundingClientRect().height < innerHeight)).toBe(true);
  await page.getByRole("button", { name: "Save prompt", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ content: "a".repeat(64_000) });
  await expect(status).toContainText("Prompt saved.");
  // The field shows what the server keeps now.
  await expect(content).toHaveValue("Saved application instructions.");
  const discard = page.getByRole("button", { name: "Discard edits", exact: true });
  const reset = page.getByRole("button", { name: "Reset all campaigns to my default", exact: true });
  await reset.click();
  await expect(question).toContainText("Reset “Story writer” in all campaigns?");
  await expect(question).toContainText("Every campaign that has its own version of this prompt uses your default again.");
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question).toHaveCount(0);
  expect(writes).toHaveLength(1);
  await reset.click();
  await question.getByRole("button", { name: "Reset all campaigns", exact: true }).click();
  await expect(status).toContainText("All campaigns now use your default for “Story writer”.");
  expect(writes[1]).toEqual({ key: "story_system", scope: "application", allCampaigns: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await captureEvidence(page.locator(".prompt-editor-form"), { path: join(tmpdir(), `prompt-library-reset-${width}.png`) });
  }
  await content.fill("Unsaved application edits");
  await reset.click();
  await expect(status).toContainText("Save or discard your changes first.");
  expect(writes).toHaveLength(2);
  await discard.click();
  await expect(content).toHaveValue("Saved application instructions.");
  expect(errors).toEqual([]);
});
