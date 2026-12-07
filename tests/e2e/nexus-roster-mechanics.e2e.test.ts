import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { expect, test } from "@playwright/test";
import { captureEvidence } from "./helpers/evidence.js";
test("invalid retained mechanics remain reachable after switching to Supporting", async ({ page }, info) => {
  const base = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
  await page.route("**/api/v1/**", route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/worlds") ? { worlds: [] } : { campaigns: [], providers: [] } }));
  await page.goto(`${base}/nexus/index.html#world-library`);
  await page.locator("#newWorld").click();
  await page.locator('[data-world-author-step="character"]').click();
  await page.locator("#addCanStartAs").click(); await page.locator("#addCanStartAsBlank").click();
  await page.locator("#characterName").fill("Recovering guide");
  await page.locator("#characterRole").fill("Guide");
  await page.getByRole("button", { name: "Continue in detailed editor" }).click();
  const sections = page.getByRole("navigation", { name: "Character sections" });
  await sections.getByRole("button", { name: /^Mechanics ·/ }).click();
  await page.locator("#characterMechanics").evaluate((node: HTMLDetailsElement) => node.open = true);
  await page.locator("#addCharacterStat").click();
  const name = page.locator('#characterStats [data-character-field=name]');
  const value = page.locator('#characterStats [data-character-field=value]');
  await name.fill("Resolve"); await value.fill("100");
  await sections.getByRole("button", { name: /^Identity ·/ }).click();
  await page.locator("#worldCharacterStoryStarts").check(); await page.locator("#worldCharacterCanStartAs").uncheck();
  await expect(sections.getByRole("button", { name: /^Mechanics ·/ })).toHaveCount(0);
  await page.locator("#saveCharacter").click();
  await expect(value).toBeFocused();
  await expect(value).toBeVisible();
  await expect(value).toHaveValue("100");
  await captureEvidence(page, { path: process.env.CAST_SCREENSHOT_ROOT ? `${process.env.CAST_SCREENSHOT_ROOT}/final-fix-supporting-mechanics-error.png` : info.outputPath("supporting-mechanics-error.png") });
  await value.fill("5");
  await expect(value).toBeFocused();
  await expect(value).toBeVisible();
  await value.press("End"); await value.press("5");
  await expect(value).toHaveValue("55");
  await page.locator("#saveCharacter").click();
  await expect(page.locator("#worldCharacterEditor")).toBeHidden();
  await expect(page.getByRole("button", { name: "Edit Recovering guide", exact: true })).toContainText("1 RPG stat");
  await page.getByRole("button", { name: "Edit Recovering guide", exact: true }).click();
  await expect(sections.getByRole("button", { name: /^Mechanics ·/ })).toHaveCount(0);
});
for (const width of [1440, 390]) test(`roster and mechanics controls expose usable Task5 presentation at ${width}`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/**", route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/worlds") ? { worlds: [] } : { campaigns: [], providers: [] } }));
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}/nexus/index.html#world-library`);
  await page.locator("#newWorld").click(); await page.locator("#worldTitle").fill("Roster");
  await page.locator('[data-world-author-step="character"]').click();
  await expect(page.getByRole("searchbox", { name: "Search characters" })).toBeVisible();
  await page.locator("#addCanStartAs").click(); await page.locator("#addCanStartAsBlank").click(); await page.locator("#characterName").fill("Mira"); await page.locator("#characterRole").fill("Guide");
  await page.getByRole("button", { name: "Continue in detailed editor" }).click();
  const section = page.getByRole("combobox", { name: "Section", exact: true });
  if (width === 390) await section.selectOption("mechanics");
  else await page.getByRole("navigation", { name: "Character sections" }).getByRole("button", { name: /^Mechanics ·/ }).click();
  await page.locator("#characterMechanics").evaluate((node: HTMLDetailsElement) => node.open = true);
  await page.locator("#addCharacterStat").click(); await page.locator('#characterStats [data-character-field=name]').fill("Resolve");
  await expect(page.locator('#characterStats textarea[data-character-field=note]')).toBeVisible();
  await page.locator('#characterStats [data-character-field=value]').fill("12");
  await page.locator('#characterStats textarea[data-character-field=note]').fill("First line\nSecond line");
  await page.getByRole("button", { name: "Remove Resolve statistic" }).click();
  await expect(page.locator(".character-workspace")).toContainText("0 statistics, 0 trackers");
  await page.getByRole("button", { name: "Undo removal" }).scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: `${process.env.CAST_SCREENSHOT_ROOT || info.outputDir}/task5-removal-${width}.png` });
  await page.getByRole("button", { name: "Undo removal" }).click();
  await expect(page.locator('#characterStats [data-character-field=name]')).toHaveValue("Resolve");
  await expect(page.locator('#characterStats textarea[data-character-field=note]')).toHaveValue("First line\nSecond line");
  await captureEvidence(page, { path: `${process.env.CAST_SCREENSHOT_ROOT || info.outputDir}/task5-mechanics-undo-${width}.png` });
  await page.locator("#saveCharacter").click();
  await expect(page.getByRole("button", { name: "Edit Mira", exact: true })).toContainText("Guide");
  await page.locator(".character-roster-controls").scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: `${process.env.CAST_SCREENSHOT_ROOT || info.outputDir}/task5-roster-${width}.png` });
  await page.getByRole("searchbox", { name: "Search characters" }).fill("missing");
  await expect(page.locator("#playableCharacterRoster")).toContainText("No characters match");
  await page.locator(".character-roster-controls").scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: `${process.env.CAST_SCREENSHOT_ROOT || info.outputDir}/task5-empty-${width}.png` });
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search characters" })).toBeFocused();
  await expect(page.getByRole("combobox", { name: "Filter character use" })).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search characters" }).fill("mira");
  await expect(page.getByRole("button", { name: "Move down Mira", exact: true })).toBeDisabled();
  await expect(page.locator("#playableCharacterRoster")).toContainText("Clear the search to reorder");
});


for (const count of [4, 1000]) test(`authored roster identities, filters and capacity at ${count}`, async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 0, worldCount: 1, campaignCount: 0 });
  const detail = fixture.worldDetails.get(fixture.worldId)!;
  const content = detail.draftContent as any;
  const summary = "漢字مرحبا" + "x".repeat(200);
  content.playableCharacters = Array.from({ length: count }, (_, index) => ({ id: `person-${index}`, name: "Same", campaignUse: ["playable", "supporting", "both"][index % 3], characterText: "", profile: { identity: { aliases: [index === 1 ? "Watcher" : "Other"] }, story: { role: "Guide", personality: summary } }, rpgStats: [], defaultTriggers: [], source: {} }));
  const api = await installLegacyUiFixture(page, fixture);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}/nexus/index.html#world-library`);
  await page.locator(`#worldManagementCarousel [data-world-id="${fixture.worldId}"]`).click();
  await page.locator("#editWorldDraft").click(); await page.locator('[data-world-author-step="character"]').click();
  const rows = page.locator(".character-roster-row");
  const listIds = (list: string) => page.locator(`[data-roster-list="${list}"] .character-roster-row`).evaluateAll(nodes => nodes.slice(0, 4).map(node => (node as HTMLElement).dataset.characterId));
  expect(await listIds("canStartAs")).toEqual(count === 4 ? ["person-0", "person-2", "person-3"] : ["person-0", "person-2", "person-3", "person-5"]);
  expect(await listIds("startsInStory")).toEqual(count === 4 ? ["person-1", "person-2"] : ["person-1", "person-2", "person-4", "person-5"]);
  expect(await page.locator("#worldAuthorDialog").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.getByRole("searchbox", { name: "Search characters" }).fill("watcher"); await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  if (count === 1000) {
    await page.locator("#addCanStartAs").click(); await page.locator("#addCanStartAsBlank").click(); await page.locator("#characterName").fill("Retained draft"); await page.locator("#characterRole").fill("Guide");
    await page.locator("#saveCharacter").click(); await expect(page.locator("#worldCharacterEditor")).toBeVisible();
    await expect(page.locator("#characterName")).toHaveValue("Retained draft"); await expect(page.locator(".character-quick-create > [role=status]")).toContainText("full");
  } else {
    await page.getByRole("button", { name: "Duplicate Same", exact: true }).first().click();
    // Person 2 is Both, so it has a row in Can start as and in Starts in the story.
    await expect(rows).toHaveCount(6);
    const ids = await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.characterId)); expect(new Set(ids).size).toBe(5);
    expect(content.playableCharacters[0].profile.story.personality).toBe(summary);
  }
  expect(api.writes).toHaveLength(0);
});

test("mechanics Undo restores imported extension and position and next removal replaces it", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 0, worldCount: 1, campaignCount: 0 });
  const content = fixture.worldDetails.get(fixture.worldId)!.draftContent as any;
  const stats = [{ id: "s1", skill: "Resolve", score: 12, covers: "One\nTwo", extra: { imported: true } }, { id: "s2", name: "Focus", value: 20, extra: [1, 2] }];
  const trackers = [{ id: "t1", label: "Oil", initialValue: "First\nSecond", updateRules: "At dusk\nAt dawn", extra: "kept" }];
  content.playableCharacters = [{ id: "mechanic-owner", name: "Mira", characterText: "Guide", campaignUse: "both", rpgStats: stats, defaultTriggers: trackers, source: { imported: true } }];
  const api = await installLegacyUiFixture(page, fixture);
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}/nexus/index.html#world-library`);
  await page.locator(`#worldManagementCarousel [data-world-id="${fixture.worldId}"]`).click(); await page.locator("#editWorldDraft").click();
  await page.locator('[data-world-author-step="character"]').click();
  // Mira is Both, so she has a card in Can start as and in Starts in the story.
  await page.getByRole("button", { name: "Edit Mira", exact: true }).first().click();
  await page.getByRole("navigation", { name: "Character sections" }).getByRole("button", { name: /^Mechanics ·/ }).click();
  await page.locator("#characterMechanics").evaluate((node: HTMLDetailsElement) => node.open = true);
  await expect(page.locator('#characterTrackers textarea[data-character-field=value]')).toHaveValue("First\nSecond");
  await expect(page.locator('#characterTrackers textarea[data-character-field=rules]')).toHaveValue("At dusk\nAt dawn");
  await page.getByRole("button", { name: "Remove Resolve statistic" }).click(); await page.getByRole("button", { name: "Undo removal" }).click();
  await expect(page.locator('#characterStats [data-character-field=name]').first()).toHaveValue("Resolve");
  await page.getByRole("button", { name: "Remove Focus statistic" }).click(); await page.getByRole("button", { name: "Remove Oil tracker" }).click();
  await page.getByRole("button", { name: "Undo removal" }).click(); await expect(page.getByRole("button", { name: "Undo removal" })).toHaveCount(0);
  await expect(page.locator('#characterStats .character-edit-row')).toHaveCount(1);
  await page.locator("#saveCharacter").click(); await page.locator("#saveWorldDraft").click();
  const saved = api.writes.find(write => write.path.endsWith("/draft"))?.body as any;
  expect(saved.content.playableCharacters[0].rpgStats).toEqual([stats[0]]);
  expect(saved.content.playableCharacters[0].defaultTriggers).toEqual(trackers);
});

for (const [list, trigger, preset] of [
  ["canStartAs", "addCanStartAs", { campaignUse: "playable", startingCastDefault: true }],
  ["startsInStory", "addStartsInStory", { campaignUse: "supporting", startingCastDefault: true }],
  ["availableToStory", "addAvailableToStory", { campaignUse: "supporting", startingCastDefault: false }]
] as const) test(`a blank character added from ${list} saves with that list's preset`, async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 0, worldCount: 1, campaignCount: 0 });
  const api = await installLegacyUiFixture(page, fixture);
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}/nexus/index.html#world-library`);
  await page.locator(`#worldManagementCarousel [data-world-id="${fixture.worldId}"]`).click(); await page.locator("#editWorldDraft").click();
  await page.locator('[data-world-author-step="character"]').click();
  if (list === "availableToStory") await page.locator('[data-roster-list="availableToStory"] > summary').click();
  await page.locator(`#${trigger}`).click(); await page.locator(`#${trigger}Blank`).click();
  await page.locator("#characterName").fill("Preset Person"); await page.locator("#characterRole").fill("Guide");
  await page.locator("#saveCharacter").click(); await expect(page.locator("#worldCharacterEditor")).toBeHidden();
  await expect(page.locator(`[data-roster-list="${list}"]`)).toContainText("Preset Person");
  await page.locator("#saveWorldDraft").click();
  await expect.poll(() => api.writes.some(write => write.path.endsWith("/draft"))).toBe(true);
  const saved = (api.writes.find(write => write.path.endsWith("/draft"))?.body as any).content.playableCharacters;
  expect(saved.find((entry: { name: string }) => entry.name === "Preset Person")).toMatchObject(preset);
});
