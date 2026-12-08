import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { tabTo } from "./helpers/keyboard.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { captureEvidence } from "./helpers/evidence.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}`;

async function capture(page: Page, info: TestInfo, name: string) {
  const path = process.env.EDITOR_PHASE2_EVIDENCE
    ? resolve(process.env.EDITOR_PHASE2_EVIDENCE, name + ".png") : info.outputPath(name + ".png");
  await captureEvidence(page, { path });
}

test("Nexus conflict link opens the sheet choices", async ({ page }, info) => {
  const data = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
  await installLegacyUiFixture(page, data);
  const id = "88888888-8888-4888-8888-888888888888";
  const person = { id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
  const boundary = { turnNumber: 1, timelineRevision: 0 }, capabilities = { castEditing: true };
  const observations = ["Scout", "Guide"].map((value, index) => ({ id: index ? "22222222-2222-4222-8222-222222222222" : "11111111-1111-4111-8111-111111111111", characterId: id, field: "story.role", value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "world", worldVersionId: id, sourcePath: "/characters/0" } }));
  await page.route("**/api/v1/meta", route => route.fulfill({ json: { capabilities } }));
  await page.route("**/cast?*", route => route.fulfill({ json: { revision: 0, boundary, characters: [person], nextCursor: null, capabilities } }));
  await page.route(`**/cast/${id}`, route => route.fulfill({ json: { revision: 0, boundary, character: person, observations, overrides: [], identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, capabilities } }));
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto(`${origin}/nexus/index.html#campaigns`);
  await page.locator(`#campaignList [data-campaign-id="${data.campaignId}"]`).click(); await page.locator("#editCampaignCharacter").click();
  const dialog = page.locator("#campaignCastDialog"); await dialog.getByRole("button", { name: "Needs attention", exact: true }).click();
  await dialog.getByRole("button", { name: "Mara · Role", exact: true }).click();
  const row = dialog.locator('.character-page [data-path="story.role"]'); await expect(row).toContainText("Scout"); await expect(row).toContainText("Guide");
  await expect(row.locator(".character-page-choice")).toHaveCount(2); await expect(row).toBeFocused(); await capture(page, info, "nexus-conflict-choices");
});
for (const width of [1440, 390]) {
  test(`Nexus sheet saves and undoes an Added Character at ${width}px`, async ({ page }, info) => {
    const data = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
    await installLegacyUiFixture(page, data);
    const person = { id: "88888888-8888-4888-8888-888888888888", name: "Mara", aliases: [], origin: { kind: "manual" }, profile: { "story.role": "Scout" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
    const boundary = { turnNumber: 1, timelineRevision: 0 }; let revision = 0;
    await page.route("**/api/v1/meta", route => route.fulfill({ json: { capabilities: { castEditing: true } } }));
    await page.route("**/cast?*", route => route.fulfill({ json: { revision, boundary, characters: [person], nextCursor: null, capabilities: { castEditing: true } } }));
    await page.route(`**/cast/${person.id}`, route => {
      if (route.request().method() !== "GET") { const body = route.request().postDataJSON(); person.profile["story.role"] = body.setOverrides?.["story.role"] ?? "Scout"; revision++; person.revision++; return route.fulfill({ json: { revision, boundary, character: person } }); }
      return route.fulfill({ json: { revision, boundary, character: person, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, capabilities: { castEditing: true } } });
    });
    await page.setViewportSize({ width, height: 900 }); await page.goto(`${origin}/nexus/index.html#campaigns`);
    await page.locator(`#campaignList [data-campaign-id="${data.campaignId}"]`).click(); await page.locator("#editCampaignCharacter").click();
    const dialog = page.locator("#campaignCastDialog"); await dialog.getByRole("button", { name: "Mara", exact: true }).click();
    const identity = dialog.locator('.character-page-section[data-section="Identity"]');
    await identity.getByRole("button", { name: "Edit", exact: true }).click(); await identity.getByRole("textbox", { name: "Role", exact: true }).fill("Guide");
    await dialog.getByRole("button", { name: "Save", exact: true }).click(); await expect(dialog.getByText("Saved Role.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Undo", exact: true })).toBeVisible(); await capture(page, info, `nexus-sheet-saved-${width}`);
    await dialog.getByRole("button", { name: "Undo", exact: true }).click(); await expect(dialog.getByText("Undone.", { exact: true })).toBeVisible();
    await expect(dialog.locator('[data-path="story.role"]')).toContainText("Scout");
  });
}

for (const kind of ["main", "supporting"] as const) {
  test(`campaign ${kind} page checks the generation lock on open and save without idle polling`, async ({ page }, info) => {
    const data = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
    const api = await installLegacyUiFixture(page, data);
    const supporting = kind === "supporting";
    const person = { id: "88888888-8888-4888-8888-888888888888", name: "Mara", aliases: [], origin: { kind: "manual" },
      profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    let castWrites = 0;
    // Without Cast editing the workspace opens on the Starting Character ("main") page.
    if (supporting) {
      await page.route("**/api/v1/meta", route => route.fulfill({ json: { capabilities: { castEditing: true } } }));
      await page.route("**/cast?*", route => route.fulfill({ json: { revision: person.revision, boundary, characters: [person], nextCursor: null, capabilities: { castEditing: true } } }));
      await page.route(`**/cast/${person.id}`, route => {
        if (route.request().method() !== "GET") {
          castWrites++;
          person.name = route.request().postDataJSON().name;
          person.revision++;
          return route.fulfill({ json: { revision: person.revision, character: person, boundary } });
        }
        return route.fulfill({ json: { revision: person.revision, character: person, boundary, observations: [], overrides: [],
          identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, capabilities: { castEditing: true } } });
      });
    }
    let lockState: "recoverable" | "pending" | "failed" = "recoverable";
    let lockReads = 0;
    await page.route(`**/campaigns/${data.campaignId}/sync-status`, route => {
      lockReads++;
      const job = { id: person.id, expectedTurnNumber: 2, operationKind: "append", replacementTurnId: null };
      return route.fulfill({ json: { ...data.syncStatus,
        pendingGeneration: lockState === "pending" ? { ...job, status: "generating", action: "Look", createdAt: "2026-09-16T12:00:00Z", updatedAt: "2026-09-16T12:00:00Z" } : null,
        generationRecovery: lockState === "pending" ? null : { ...job, status: lockState, attempts: 1, errorCode: null, errorMessage: null, resultTurnId: null }
      } });
    });
    await page.clock.install();
    await page.setViewportSize({ width: supporting ? 390 : 1440, height: supporting ? 844 : 900 });
    await page.goto(`${origin}/nexus/index.html#campaigns`);
    await page.locator(`#campaignList [data-campaign-id="${data.campaignId}"]`).click();
    await page.locator("#editCampaignCharacter").click();
    const dialog = page.locator("#campaignCastDialog");
    if (supporting) await dialog.getByRole("button", { name: "Mara", exact: true }).click();
    await expect(dialog.locator(".character-page h1")).toHaveText(supporting ? "Mara" : "The Observer");
    const identity = dialog.locator('.character-page-section[data-section="Identity"]');
    const edit = identity.getByRole("button", { name: "Edit", exact: true });
    const recheck = dialog.getByRole("button", { name: "Check again", exact: true });
    const save = identity.getByRole("button", { name: "Save", exact: true });
    const name = identity.getByRole("textbox", { name: "Name", exact: true });
    await expect(edit).toBeDisabled();
    await expect(dialog).toContainText("Finish or resolve the current generation before editing characters.");
    lockState = "failed";
    await recheck.click();
    await expect(edit).toBeEnabled();
    await edit.click();
    await name.fill("Draft companion");
    const readsAfterOpening = lockReads;
    lockState = "pending";
    await page.clock.fastForward(8000);
    await expect(name).toBeEditable();
    expect(lockReads).toBe(readsAfterOpening);
    await save.click();
    await expect(save).toBeDisabled();
    await expect(recheck).toBeVisible();
    await expect(name).toHaveValue("Draft companion");
    expect(lockReads).toBe(readsAfterOpening + 1);
    const profileWrites = () => api.writes.filter(write => write.method === "PUT" && write.path.endsWith("/character-profile"));
    expect(castWrites + profileWrites().length).toBe(0);
    await expect(dialog).toContainText(/Finish or resolve/);
    await recheck.scrollIntoViewIfNeeded();
    const screenshot = `campaign-${kind}-blocked-save.png`;
    await captureEvidence(page, { path: process.env.EDITOR_FINAL_EVIDENCE ? resolve(process.env.EDITOR_FINAL_EVIDENCE, screenshot) : info.outputPath(screenshot) });
    lockState = "failed";
    await recheck.click();
    await expect(name).toHaveValue("Draft companion");
    await expect(dialog).not.toContainText(/Finish or resolve/);
    await save.click();
    await expect(dialog.locator(".character-page h1")).toHaveText("Draft companion");
    await expect.poll(() => castWrites + profileWrites().length).toBe(1);
  });
}

for (const surface of ["Story", "campaign"] as const) for (const width of [1440, 390]) {
  test(`${surface} Starting Character page compares the latest and saves only the author's changes by keyboard at ${width}px`, async ({ page }, info) => {
    const fixture = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
    await installLegacyUiFixture(page, fixture);
    // Cast editing off: both surfaces open the workspace on the Starting Character page.
    await page.route("**/api/v1/meta", route => route.fulfill({ json: { application: { name: "Infinite Quest Nexus", version: "fixture", commit: null, builtAt: null }, capabilities: { castEditing: false, systemArchive: false } } }));
    const url = `**/api/v1/campaigns/${fixture.campaignId}/character-profile`;
    const profile = characterProfileSchema.parse({ story: { role: "Scout" }, identity: { pronouns: "they/them" } });
    let latest = { name: "The Observer", profile, revision: 3 };
    let attempts = 0;
    await page.route(url, route => {
      if (route.request().method() === "GET") return route.fulfill({ json: {
        ...latest, campaignId: fixture.campaignId, characterId: "fixture-observer", storedProfile: { name: latest.name, profile: latest.profile },
        inheritedFromSnapshot: false, legacyCharacterText: "", rpgStats: [], defaultTriggers: []
      } });
      const body = route.request().postDataJSON();
      attempts++;
      if (attempts === 1) {
        expect(body.expectedRevision).toBe(3);
        latest = { ...latest, name: "Concurrent rename", revision: 4 };
        return route.fulfill({ status: 409, json: { error: "fixture_error", message: "The campaign state changed.", details: { code: "state_revision_changed" } } });
      }
      // The concurrent rename is kept: only the author's Role change is written over the latest profile.
      expect(body).toMatchObject({ name: "Concurrent rename", expectedRevision: 4,
        profile: { identity: { pronouns: "they/them" }, story: { role: "Archivist" } } });
      latest = { name: body.name, profile: body.profile, revision: 5 };
      return route.fulfill({ json: { ...latest, campaignId: fixture.campaignId } });
    });
    await page.setViewportSize({ width, height: 900 });
    const isStory = surface === "Story";
    const opener = page.locator(isStory ? "#btnOpenCast" : "#editCampaignCharacter");
    if (isStory) {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route(`**/story/${fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
      await page.goto(`${origin}/story/${fixture.campaignId}`);
      await expect(page.locator("#storySyncStatus")).toHaveText("Story synced");
      // Story reads Cast editing from /meta; the version label shows once it has answered.
      await expect(page.locator("#storyNexusVersion")).toHaveText("Nexus vfixture");
    } else {
      await page.goto(`${origin}/nexus/index.html#campaigns`);
      await page.locator(`#campaignList [data-campaign-id="${fixture.campaignId}"]`).press("Enter");
      await expect(page.locator("#campaignTitle")).toHaveValue("Fixture Campaign 1");
    }
    await opener.press("Enter");
    const dialog = page.locator("#campaignCastDialog");
    await expect(dialog.locator(".character-page h1")).toHaveText("The Observer");
    const identity = dialog.locator('.character-page-section[data-section="Identity"]');
    await tabTo(page, identity.getByRole("button", { name: "Edit", exact: true }));
    await page.keyboard.press("Enter");
    const name = identity.getByRole("textbox", { name: "Name", exact: true });
    const role = identity.getByRole("textbox", { name: "Role", exact: true });
    const save = identity.getByRole("button", { name: "Save", exact: true });
    await expect(name).toBeFocused();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await capture(page, info, `${surface}-editor-${width}`);
    await tabTo(page, role);
    await page.keyboard.press("Control+a");
    await page.keyboard.type("Archivist");
    await tabTo(page, save);
    await page.keyboard.press("Enter");
    const compare = identity.getByRole("button", { name: "Compare latest", exact: true });
    await expect(compare).toBeVisible();
    await expect(identity.getByRole("alert")).toContainText("This character changed. Your edit is kept; compare the latest before saving.");
    await expect(role).toHaveValue("Archivist");
    await tabTo(page, compare);
    await page.keyboard.press("Enter");
    // The untouched Name shows the concurrent rename; the author's Role stays, with the latest value beside it.
    await expect(name).toHaveValue("Concurrent rename");
    await expect(role).toHaveValue("Archivist");
    await expect(identity).toContainText("Latest: Scout");
    await capture(page, info, `${surface}-conflict-${width}`);
    await tabTo(page, save);
    await page.keyboard.press("Enter");
    await expect(identity.getByRole("status")).toContainText("Saved Role.");
    await expect(dialog.locator(".character-page h1")).toHaveText("Concurrent rename");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    expect(attempts).toBe(2);
  });
}
