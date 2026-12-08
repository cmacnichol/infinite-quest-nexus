import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { mockAuthoringSession } from "./helpers/authoring-session.js";
import { captureViewport, setZoom, zoomContext } from "./helpers/native-zoom.js";

const screenshotRoot = () => process.env.CAST_SCREENSHOT_ROOT ?? "test-results";
async function zoomAndRecord(context: BrowserContext, page: Page, origin: string, name: string) {
  const record = await setZoom(context, page, origin);
  await captureViewport(context, page, screenshotRoot(), name);
  await writeFile(resolve(screenshotRoot(), `${name}.json`), JSON.stringify(record, null, 2));
}

test("Nexus sheet edits and undoes at native 200 percent", async ({}, info) => {
  const context = await zoomContext(info, "native-zoom-extra-");
  try {
    const page = context.pages()[0] ?? await context.newPage(); const data = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 }); await installLegacyUiFixture(page, data);
    const person = { id: "88888888-8888-4888-8888-888888888888", name: "Mara", aliases: [], origin: { kind: "manual" }, profile: { "story.role": "Scout" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 }; const boundary = { turnNumber: 1, timelineRevision: 0 }; let revision = 0;
    await page.route("**/api/v1/meta", route => route.fulfill({ json: { capabilities: { castEditing: true } } }));
    await page.route("**/cast?*", route => route.fulfill({ json: { revision, boundary, characters: [person], nextCursor: null, capabilities: { castEditing: true } } }));
    await page.route(`**/cast/${person.id}`, route => { if (route.request().method() !== "GET") { const body = route.request().postDataJSON(); person.profile["story.role"] = body.setOverrides?.["story.role"] ?? "Scout"; revision++; person.revision++; return route.fulfill({ json: { revision, boundary, character: person } }); } return route.fulfill({ json: { revision, boundary, character: person, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, capabilities: { castEditing: true } } }); });
    const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}`; await page.goto(`${origin}/nexus/index.html#campaigns`); await page.locator(`#campaignList [data-campaign-id="${data.campaignId}"]`).click(); await page.locator("#editCampaignCharacter").click(); const dialog = page.locator("#campaignCastDialog"); await dialog.getByRole("button", { name: "Mara", exact: true }).click();
    await zoomAndRecord(context, page, origin, "nexus-sheet-native-zoom-200"); const identity = dialog.locator('.character-page-section[data-section="Identity"]'); await identity.getByRole("button", { name: "Edit", exact: true }).focus(); await page.keyboard.press("Enter"); const role = identity.getByRole("textbox", { name: "Role", exact: true }); await expect(identity.getByRole("textbox", { name: "Name", exact: true })).toBeFocused(); await role.fill("Guide"); await role.evaluate(node => node.scrollIntoView({ block: "center" })); const roleBounds = await role.evaluate(node => { const field = node.getBoundingClientRect(), container = node.closest("dialog")!.getBoundingClientRect(); return { top: field.top, bottom: field.bottom, containerTop: container.top, containerBottom: container.bottom }; }); expect(roleBounds.top).toBeGreaterThanOrEqual(roleBounds.containerTop); expect(roleBounds.bottom).toBeLessThanOrEqual(roleBounds.containerBottom); await captureViewport(context, page, screenshotRoot(), "nexus-sheet-native-zoom-200-edited"); const save = identity.getByRole("button", { name: "Save", exact: true }); const cancel = identity.getByRole("button", { name: "Cancel", exact: true }); await save.evaluate(node => node.scrollIntoView({ block: "center" })); for (const control of [save, cancel]) { const bounds = await control.evaluate(node => { const rect = node.getBoundingClientRect(), container = node.closest("dialog")!.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, containerTop: container.top, containerBottom: container.bottom, viewportHeight: innerHeight }; }); expect(bounds.top).toBeGreaterThanOrEqual(Math.max(0, bounds.containerTop)); expect(bounds.bottom).toBeLessThanOrEqual(Math.min(bounds.viewportHeight, bounds.containerBottom)); } await save.click(); await dialog.getByRole("button", { name: "Undo", exact: true }).click(); await expect(dialog.getByText("Undone.", { exact: true })).toBeVisible();
  } finally { await context.close(); }
});

test("Web-Next world workspace edits at native 200 percent", async ({}, info) => {
  const context = await zoomContext(info, "native-zoom-extra-");
  try {
    const page = context.pages()[0] ?? await context.newPage(); await mockAuthoringSession({ context });
    const draft = { schemaVersion: 5, world: { title: "Glass Atlas", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" }, playableCharacters: [], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {} };
    const candidate = { id: "hero", name: "Ilyra", characterText: "", campaignUse: "playable", startingCastDefault: true, alwaysInContext: false, rpgStats: [], defaultTriggers: [], source: {} };
    await page.addInitScript(session => sessionStorage.setItem("iqn:character-workspace:session:local", JSON.stringify(session)), { version: 1, key: "local", origin: "world-editor", mode: "edit", workflowId: "workflow-1", parentRoute: "/app/worlds/world-1?tab=characters", expectedWorldRevision: 4, parentDraft: draft, worldContext: draft, rosterSummaries: [], candidate, expiresAt: Date.now() + 60_000 });
    const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}`; await page.goto(`${origin}/app/characters/local`); await expect(page.locator('[data-page="character-workspace"]')).toBeVisible(); await zoomAndRecord(context, page, origin, "web-next-world-native-zoom-200"); await page.locator('[data-character-stage="story"]').click(); const role = page.locator('[name="candidate.profile.story.role"]'); await role.focus(); await role.fill("Zoom navigator"); await expect(role).toHaveValue("Zoom navigator"); await expect(role).toBeInViewport(); const geometry = await role.evaluate(node => ({ bottom: node.getBoundingClientRect().bottom, footerTop: document.querySelector(".character-progress-ledger")!.getBoundingClientRect().top })); expect(geometry.bottom).toBeLessThanOrEqual(geometry.footerTop); await captureViewport(context, page, screenshotRoot(), "web-next-world-native-zoom-200-edited");
  } finally { await context.close(); }
});
