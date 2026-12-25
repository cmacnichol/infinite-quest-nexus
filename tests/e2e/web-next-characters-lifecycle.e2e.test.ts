import { expect, test } from "@playwright/test";
import { campaignId, fixture } from "./helpers/web-next-sheet-fixture.js";
import { captureEvidence } from "./helpers/evidence.js";
import { webNextStory } from "./helpers/web-next-story.js";
import { chooseOption } from "./helpers/controls.js";
import { routeWorldDraftPromotion, saveWithDefaultChoices } from "./helpers/world-draft-promotion.js";

/** Web-next's story view hosts the shared Characters panel: lifecycle actions live in the page's More actions menu. */
for (const width of [1280, 390]) test(`Web-Next lifecycle: guarded Merge, Undo merge, Remove and Restore at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page, false, true);
  const id = "88888888-8888-4888-8888-888888888888", sourceId = "99999999-9999-4999-8999-999999999999", mergeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const boundary = { turnNumber: 1, timelineRevision: 0 }, writes: any[] = [];
  let revision = 0, removed = false, merged = false;
  const person = () => ({ id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: { "story.role": "Guide" }, pinned: false, ignored: false, revision, firstObservedTurn: 1, lastObservedTurn: 1, removed, activeMerges: merged ? [{ mergeEventId: mergeId, sourceCharacterId: sourceId, sourceName: "Sera", canUndo: true }] : [] });
  const source = () => ({ id: sourceId, name: "Sera", aliases: [], origin: { kind: "discovered" }, profile: { "story.role": "Guard" }, pinned: false, ignored: false, removed: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  const detail = (character: any) => ({ character, revision, boundary, observations: [], overrides: [], autoMatches: [], identityEvents: [], unresolvedCandidateIds: [], capabilities: { castEditing: true, castLifecycle: true } });
  await page.route("**/api/v1/**", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname, tail = path.split("/cast/")[1];
    const send = (json: unknown) => route.fulfill({ json });
    if (path.endsWith("/cast/workspace-status")) return send({ revision, boundary, capabilities: { editing: true, discovery: false, autoMatch: false, backfill: false, context: false }, contextDisabledReason: null, counts: { identities: 0, details: 0, conflicts: 0 }, tracking: null });
    if (path.endsWith("/cast")) return send({ revision, boundary, characters: url.searchParams.get("filter") === "removed" ? (removed ? [person()] : []) : [person(), ...(merged ? [] : [source()])].filter(item => !item.removed), nextCursor: null, capabilities: { castEditing: true, castLifecycle: true } });
    if (tail === id) return send(detail(person()));
    if (tail === sourceId) return send(detail(source()));
    if (tail === `${id}/merge-preview`) return send({ target: (({ capabilities, ...rest }) => rest)(detail(person())), source: (({ capabilities, ...rest }) => rest)(detail(source())), aliasCandidates: ["Sera"], fields: [{ path: "story.role", target: "Guide", source: "Guard", choiceRequired: true, defaultChoice: null, allowedChoices: ["target", "source"] }] });
    if (tail === `${id}/unmerge-preview`) return send({ target: person(), source: source(), revision, boundary, expectedCharacterRevision: revision, expectedSourceCharacterRevision: 0 });
    if (tail && req.method() === "POST") { writes.push({ tail, input: req.postDataJSON() }); revision++; if (tail.endsWith("/merge")) merged = true; if (tail.endsWith("/unmerge")) merged = false; if (tail.endsWith("/remove")) removed = true; if (tail.endsWith("/restore")) removed = false; return send({ character: person(), revision, boundary }); }
    return route.fallback();
  });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}/app/story/${campaignId}`);
  await expect(page.locator(webNextStory.characters)).toBeEnabled();
  await page.locator(webNextStory.characters).click();
  const workspace = page.locator("dialog.cast-dialog");
  await workspace.locator(`.cast-roster-card[data-character-id="${id}"]`).getByRole("button", { name: "Mara", exact: true }).click();
  await expect(workspace.locator(".character-page h1")).toHaveText("Mara");
  const more = workspace.getByRole("button", { name: "More actions", exact: true });
  const menuAction = async (name: string) => { await more.click(); await workspace.getByRole("menuitem", { name, exact: true }).click(); };
  // An unsaved section edit guards Merge: Keep editing keeps the draft; Discard goes ahead.
  const identity = workspace.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByLabel("Name", { exact: true }).fill("Draft");
  await menuAction("Merge");
  const prompt = identity.getByRole("alertdialog");
  await expect(prompt).toContainText("Discard unsaved changes to Identity?");
  await expect(page.locator("dialog.cast-lifecycle")).toHaveCount(0);
  await prompt.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Draft");
  await menuAction("Merge");
  await identity.getByRole("alertdialog").getByRole("button", { name: "Discard changes", exact: true }).click();
  let modal = page.locator("dialog.cast-lifecycle");
  await modal.getByRole("button", { name: "Sera", exact: true }).click(); await expect(modal).toContainText("Merge Sera into Mara.");
  await captureEvidence(page, { path: info.outputPath(`lifecycle-merge-${width}.png`) });
  await chooseOption(modal.locator("wa-select"), "source"); await modal.getByRole("button", { name: "Confirm merge" }).click();
  await expect(modal).toHaveCount(0);
  // The merged page names its source and offers Undo merge.
  await expect(workspace.locator(".character-page h1")).toHaveText("Mara");
  await expect(workspace).toContainText("Sera merged into Mara.");
  await expect(workspace.getByText("Merged from Sera", { exact: true })).toBeVisible();
  await workspace.getByRole("button", { name: "Undo merge" }).click(); modal = page.locator("dialog.cast-lifecycle"); await modal.getByRole("button", { name: "Confirm undo merge" }).click(); await expect(modal).toHaveCount(0);
  await expect(workspace).toContainText("Merge undone.");
  await expect(workspace.getByText("Merged from Sera", { exact: true })).toHaveCount(0);
  await menuAction("Remove"); modal = page.locator("dialog.cast-lifecycle"); await captureEvidence(page, { path: info.outputPath(`lifecycle-remove-${width}.png`) }); await modal.getByRole("button", { name: "Confirm remove" }).click();
  await expect(modal).toHaveCount(0);
  // Remove returns to the roster, where Mara is no longer listed.
  await expect(workspace).toContainText("Mara removed. Use the Removed filter to restore them.");
  await expect(workspace.locator(`.cast-roster-card[data-character-id="${id}"]`)).toHaveCount(0);
  // A removed character is found under the Removed filter and restored from its page.
  await workspace.locator('.cast-roster-chip[data-filter="removed"]').click();
  await workspace.getByRole("button", { name: "Mara", exact: true }).click();
  await expect(workspace.locator(".character-page-badges")).toContainText("Removed");
  await menuAction("Restore"); modal = page.locator("dialog.cast-lifecycle"); await modal.getByRole("button", { name: "Restore character" }).click(); await expect(modal).toHaveCount(0);
  await expect(workspace).toContainText("Mara restored.");
  await expect(workspace.locator(".character-page h1")).toHaveText("Mara");
  await expect(workspace.locator(".character-page-badges")).not.toContainText("Removed");
  expect(writes.map(write => write.tail.split("/").at(-1))).toEqual(["merge", "unmerge", "remove", "restore"]);
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
});

test("Web-Next Add to world draft shows what cannot be copied, and names the field when the save is refused", async ({ page }, info) => {
  const id = "88888888-8888-4888-8888-888888888888";
  await fixture(page, false, true);
  const requests = await routeWorldDraftPromotion(page, id);
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}/app/story/${campaignId}`);
  await expect(page.locator(webNextStory.characters)).toBeEnabled();
  await page.locator(webNextStory.characters).click();
  const workspace = page.locator("dialog.cast-dialog").first();
  await workspace.locator(`.cast-roster-card[data-character-id="${id}"]`).getByRole("button", { name: "Mara", exact: true }).click();
  await workspace.getByRole("button", { name: "More actions", exact: true }).click();
  await workspace.getByRole("menuitem", { name: "Add to world draft", exact: true }).click();
  const dialog = page.locator("dialog.cast-lifecycle");
  await saveWithDefaultChoices(dialog, requests);
  await expect(workspace).toContainText("Saved to the world draft.");
  await captureEvidence(page, { path: info.outputPath("add-to-world-draft.png") });
});
