import { expect, type Locator, type Page } from "@playwright/test";
import { optionsOf } from "./controls.js";

const worldId = "33333333-3333-4333-8333-333333333333", tooMany = Array.from({ length: 51 }, (_, index) => `Mark ${index + 1}`);

/** A character whose features fit the world and whose clothing does not. The first save is refused and names a field. */
export async function routeWorldDraftPromotion(page: Page, characterId: string) {
  const requests: { mode: string; selections: { destinationPath: string; sourcePath: string }[] }[] = [];
  const field = (path: string, sourcePath: string, value: string | string[], unselectableReason?: string) =>
    ({ path, candidates: [{ sourcePath, value, ...(unselectableReason ? { unselectableReason } : {}) }], tickedByDefault: !unselectableReason, requiredOnAdd: path === "name" });
  const shared = { revision: 0, boundary: { turnNumber: 1, timelineRevision: 0 }, capabilities: { castEditing: true, castLifecycle: true } };
  const character = { id: characterId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
  await page.route("**/cast?*", route => route.fulfill({ json: { ...shared, characters: [character], nextCursor: null } }));
  await page.route(`**/cast/${characterId}`, route => route.fulfill({ json: { ...shared, character, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [] } }));
  await page.route("**/api/v1/worlds", route => route.fulfill({ json: { worlds: [{ id: worldId, title: "Fixture world", status: "active" }] } }));
  await page.route(`**/cast/${characterId}/promotion-preview**`, route => route.fulfill({ json: { worldId, draftRevision: 1, characterRevision: 0, castRevision: 0, boundary: { turnNumber: 1, timelineRevision: 0 }, matches: [],
    destinations: [field("name", "name", "Mara"), field("appearance.distinguishingFeatures", "current.appearance.distinguishingFeatures", ["A scar", "An anchor tattoo"]),
      field("identity.aliases", "identity.aliases", tooMany, "world_limit"), field("story.role", "current.story.role", "Rolls 2d6", "mechanics_language")] } }));
  await page.route(`**/cast/${characterId}/promote`, route => {
    requests.push(route.request().postDataJSON());
    return requests.length > 1 ? route.fulfill({ json: { worldId, draftRevision: 2, characterId: "new" } }) : route.fulfill({ status: 422, json: { code: "cast_invalid_request", error: "CastValidationError",
      message: "Check the character fields and request limits.", details: { fields: [{ path: "appearance.distinguishingFeatures", code: "invalid_type" }] } } });
  });
  return requests;
}

/** Saves with the default choices: what cannot be copied says so first, a refusal names the field, and the second try saves. */
export async function saveWithDefaultChoices(dialog: Locator, requests: Awaited<ReturnType<typeof routeWorldDraftPromotion>>) {
  await dialog.getByRole("button", { name: "Review fields" }).click();
  const box = (name: string) => dialog.getByRole("checkbox", { name, exact: true });
  await expect(box("Distinguishing features")).toBeChecked();
  for (const name of ["Aliases", "Role"]) { await expect(box(name)).toBeDisabled(); await expect(box(name)).not.toBeChecked(); }
  await expect(dialog).toContainText("has more entries, than a world character can hold");
  await expect(dialog).toContainText("This text contains game mechanics, so it cannot be copied to the world.");
  await expect(optionsOf(dialog).filter({ hasText: "too long or too many entries, cannot be copied" })).toHaveCount(1);
  const save = dialog.getByRole("button", { name: "Confirm draft change" });
  await save.click();
  await expect(dialog.getByRole("status")).toHaveText("Nothing was saved to the world draft. “Distinguishing features” is not in the form that a world character needs.");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ mode: "add", selections: [{ destinationPath: "name", sourcePath: "name" }, { destinationPath: "appearance.distinguishingFeatures", sourcePath: "current.appearance.distinguishingFeatures" }] });
}
