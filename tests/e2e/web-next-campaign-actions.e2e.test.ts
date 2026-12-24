import { expect, test, type Locator, type Page } from "@playwright/test";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { captureEvidence } from "./helpers/evidence.js";
import { chooseOption, tick } from "./helpers/controls.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });

const jobId = "job-1";

async function open(page: Page, section: string, change: (fixture: ReturnType<typeof legacyUiFixture>) => void = () => undefined) {
  const fixture = legacyUiFixture({ turnCount: 2, worldCount: 2, campaignCount: 1 });
  Object.assign(fixture.campaigns[0]!, { turnControlStyle: "action_only" });
  change(fixture);
  const api = await installLegacyUiFixture(page, fixture);
  const campaign = `/api/v1/campaigns/${fixture.campaignId}`;
  const questions: string[] = [];
  const answers: boolean[] = [];
  page.on("dialog", async dialog => {
    questions.push(dialog.message());
    if (answers.shift()) await dialog.accept();
    else await dialog.dismiss();
  });
  await page.goto(`/app/campaigns/${fixture.campaignId}/${section}`);
  await expect(page.locator("#campaign-section")).toHaveAttribute("aria-busy", "false");
  return { fixture, api, campaign, questions, answers };
}

/** The first click is refused, so it must send nothing. The second is confirmed. */
async function confirmed(page: Page, opened: Awaited<ReturnType<typeof open>>, name: string, question: RegExp, path: string) {
  const button = page.getByRole("button", { name, exact: true }).first();
  opened.answers.push(false, true);
  const before = opened.api.writes.length;
  await button.click();
  await expect.poll(() => opened.questions.length).toBe(1);
  await expect(button).toBeEnabled();
  expect(opened.api.writes.slice(before)).toEqual([]);
  const sent = page.waitForRequest(request => request.method() !== "GET" && new URL(request.url()).pathname === path);
  await button.click();
  const request = await sent;
  expect(opened.questions).toEqual([expect.stringMatching(question), expect.stringMatching(question)]);
  return { method: request.method(), body: request.postDataJSON() as unknown };
}

const question = (page: Page) => page.locator("dialog.confirm-action");
const press = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true }).click();

test("moving a campaign to a newer world version asks first and sends that version", async ({ page }) => {
  const newer = "00000000-0000-4000-8000-000000000777";
  const opened = await open(page, "world-transfer", (fixture) => {
    const world = fixture.worldDetails.get(fixture.worldId) as { versions: object[] };
    world.versions = [...world.versions, { id: newer, versionNumber: 2, releaseNotes: "A new pier", publishedAt: "2026-01-02T00:00:00Z" }];
  });
  await press(page, "Move campaign");
  await expect(question(page)).toContainText("Move to version 2?");
  await press(question(page), "Cancel");
  await expect(question(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Move campaign" })).toBeFocused();
  expect(opened.api.writes).toEqual([]);
  await press(page, "Move campaign");
  await press(question(page), "Move campaign");
  await expect.poll(() => opened.api.writes).toEqual([{ method: "POST", path: `${opened.campaign}/migrate-world`, body: { worldVersionId: newer, note: "" } }]);
});

test("continuing in another world shows what the check found, and copies the campaign as it was checked", async ({ page }) => {
  const opened = await open(page, "world-transfer"), target = opened.fixture.worlds[1]!, copy = opened.fixture.campaignId;
  const base = { expectedActiveTurnNumber: 2, expectedStateRevision: 7, sourceFingerprint: "f".repeat(64) };
  await page.route(`**${opened.campaign}/transfer-world/preview`, route => route.fulfill({ json: { ...base, allowed: true, counts: { turns: 2 }, findings: [{ code: "x", severity: "warning", scope: "character", message: "The Observer is not in that world." }] } }));
  const sent: unknown[] = [];
  await page.route(`**${opened.campaign}/transfer-world`, route => { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 201, json: { targetCampaignId: copy } }); });
  const form = page.locator('[data-campaign-world="transfer"]'), choice = form.locator("wa-select").first(), version = form.locator("wa-select").nth(1);
  const at = "2026-12-01T10:00:00.000Z", newest = "00000000-0000-4000-8000-000000000777";
  const versions = [String(target.latestVersionId), newest].map((id, index) => ({ id, versionNumber: index + 1, sourceHash: null, releaseNotes: "", createdFromRevision: 1, publishedAt: at, createdAt: at, deletable: true, deletionBlockers: { currentCampaigns: 0, campaignMigrations: 0, campaignTransfers: 0, chronicleMemories: 0, modelChains: 0 }, detachments: { drafts: 0, forks: 0, imports: 0 } }));
  await page.route(`**/api/v1/worlds/${target.id}`, route => route.fulfill({ json: { id: target.id, title: target.title, status: "active", imageUrl: "", forkedFromWorldId: null, forkedFromWorldVersionId: null, createdAt: at, updatedAt: at, draftRevision: null, draftContent: null, draftBasedOnWorldVersionId: null, draftUpdatedAt: null, versions, campaigns: [] } }));
  // Worlds are offered by name. The campaign's own world is not a target.
  await expect(choice.locator("wa-option:not([disabled])")).toHaveText([/^\s*Fixture World 2\s*$/u]);
  await expect(version).toBeHidden();
  await press(form, "Check the other world");
  await expect(form.getByText("Choose a world.")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Other world" })).toHaveAttribute("aria-invalid", "true");
  await chooseOption(choice, String(target.id));
  await expect(version).toHaveJSProperty("value", newest);
  await chooseOption(version, String(target.latestVersionId));
  await press(form, "Check the other world");
  await expect(form.getByRole("status")).toContainText("Ready to copy 2 accepted turns.");
  await expect(form.getByRole("status")).toContainText("The Observer is not in that world.");
  await expect(form.getByRole("button", { name: "Create the copy" })).toBeDisabled();
  await tick(form.getByRole("checkbox"), true);
  await press(form, "Create the copy");
  await expect(page).toHaveURL(new RegExp(`/app/campaigns/${copy}/overview$`, "u"));
  expect(sent).toEqual([expect.objectContaining({ ...base, targetWorldVersionId: target.latestVersionId, characterStrategy: "preserve_source" })]);
});

test("history shows only the opening sentence of each turn", async ({ page }) => {
  await open(page, "history");
  const turn = page.locator('article[data-turn-number="1"]');
  await expect(turn.locator(".turn-narration")).toHaveText("The synthetic station remains quiet in scene 1.");
  await expect(page.locator("#campaign-section")).not.toContainText("pale chalk mark");
});

for (const [name, question, path] of [["Branch", /Create a separate campaign/u, "branch"], ["Rewind", /remove every later accepted turn/u, "rewind"]] as const) {
  test(`${name} on an earlier turn asks first and sends that turn`, async ({ page }) => {
    const opened = await open(page, "history");
    await page.locator('article[data-turn-number="1"]').getByText("Manage turn").click();
    expect(await confirmed(page, opened, name, question, `${opened.campaign}/${path}`))
      .toMatchObject({ method: "POST", body: { targetTurnNumber: 1, expectedCurrentTurnNumber: 2 } });
  });
}

test("rebuilding a turn's illustrations asks first", async ({ page }) => {
  const opened = await open(page, "history");
  const turn = opened.fixture.turns[0]!;
  await page.locator('article[data-turn-number="1"]').getByText("Manage turn").click();
  expect(await confirmed(page, opened, "Rebuild illustrations", /Rebuild illustration segments for turn 1/u, `/api/v1/turns/${turn.id}/illustration-segments`))
    .toEqual({ method: "POST", body: { mode: "rebuild" } });
});

test("a narration correction sends the revision it was based on", async ({ page }) => {
  const opened = await open(page, "history");
  const path = `${opened.campaign}/turns/${opened.fixture.turns[0]!.id}/correction`;
  await page.route(`**${path}`, (route, request) => request.method() === "GET"
    ? route.fulfill({ json: { correctionRevision: 3, effectiveNarration: "Accepted text." } }) : route.fallback());
  await page.locator('article[data-turn-number="1"]').getByText("Manage turn").click();
  await page.getByRole("button", { name: "Edit narration" }).first().click();
  const narration = page.locator('#narration-correction-dialog [name="narration"]');
  await expect(narration).toHaveValue("Accepted text.");
  await narration.fill("Corrected text.");
  await page.locator('#narration-correction-dialog button[type="submit"]').click();
  await expect(page.locator("#narration-correction-dialog")).not.toBeVisible();
  expect(opened.api.writes).toEqual([{ method: "PATCH", path, body: { narration: "Corrected text.", expectedCorrectionRevision: 3, expectedActiveTurnNumber: 2, source: "user_edit" } }]);
});

test("deleting a campaign needs its title, then returns to the campaign list", async ({ page }) => {
  const opened = await open(page, "data");
  await expect(page.getByRole("link", { name: "Export Campaign Archive" })).toHaveAttribute("href", `${opened.campaign}/export`);
  await expect(page.getByRole("link", { name: "Export as web page" })).toHaveAttribute("href", `${opened.campaign}/readable-export?format=html`);
  await expect(page.getByRole("link", { name: "Export as Markdown" })).toHaveAttribute("href", `${opened.campaign}/readable-export?format=markdown`);
  await press(page, "Delete campaign");
  const typed = question(page).getByRole("textbox"), confirm = question(page).getByRole("button", { name: "Delete campaign", exact: true });
  await expect(typed).toBeFocused();
  await expect(confirm).toBeDisabled();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  expect(opened.api.writes).toEqual([]);
  await press(page, "Delete campaign");
  await typed.fill("Fixture Campaign 1");
  await captureEvidence(page, { path: "test-results/review-assets/web-next-worlds-and-campaigns/delete-campaign.png" });
  await confirm.click();
  await expect(page).toHaveURL(/\/app\/campaigns$/u);
  expect(opened.api.writes).toEqual([{ method: "DELETE", path: opened.campaign, body: { confirmation: "DELETE", expectedTitle: "Fixture Campaign 1" } }]);
});

test("the overview adds up the reported costs without holding up the page", async ({ page }) => {
  const opened = await open(page, "overview");
  await expect(page.locator("[data-campaign-costs]")).toContainText("No provider has reported a cost");
  await page.route(`**${opened.campaign}/cost-summary`, route => route.fulfill({ json: { hasReportedCosts: true, totals: [{ currency: "USD", amount: "1.5", byCategory: { story: "1.25", image: "0.25", memory: "0" }, historicalAndUnattributedOperations: "0.5" }] } }));
  await page.reload();
  await expect(page.getByRole("row", { name: "Total $1.50" })).toBeVisible();
  await expect(page.getByRole("row", { name: "Illustrations $0.25" })).toBeVisible();
});

test("malformed Game trackers are reported beside the field and nothing is saved", async ({ page }) => {
  const opened = await open(page, "state");
  const trackers = page.locator('#state-form textarea[name="trackers"]');
  await trackers.evaluate(element => { element.closest("details")?.setAttribute("open", ""); });
  await trackers.fill("[not json");
  await page.locator('#state-form button[type="submit"]').click();
  await expect(trackers).toHaveAttribute("aria-invalid", "true");
  await expect(trackers).toBeFocused();
  await expect(page.locator("label").filter({ has: page.locator('textarea[name="trackers"]') }).locator(".campaign-field-error")).toContainText("must contain valid JSON");
  expect(opened.api.writes).toEqual([]);
});

for (const width of [1280, 390]) test(`Story context compares the estimate with accepted cache evidence at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 960 });
  const { campaign } = await open(page, "chronicle");
  const plan = {
    sections: [{ name: "worldCanon", tokens: 138 }, { name: "storyLedger", tokens: 56 }, { name: "chronicle", tokens: 210 }],
    contextTokens: 1452, writerTokens: 4120, reviewerTokens: 6200, campaignBudget: 32000, writerLimit: 28672, reviewerLimit: 8000,
    recentTurns: [4, 5], chronicleTurns: [1, 3], ledgerTurns: [1, 2, 3], factTurns: [1], recentTarget: 3, ledgerCovered: 2,
    unreadThrough: null, gaps: 0, filtered: 0, oversized: 0, ledgerBudgetOmitted: 0, factsOmitted: 0, chronicleOmitted: 1,
    unexamined: 0, excerpts: 1, reasons: ["request_limit"], retrieval: null
  };
  await page.route(`**${campaign}/memory/story-context-preview`, async route => {
    expect(route.request().postDataJSON()).toEqual({ budgetTokens: 32000, turnNumber: 6, query: "Visit the harbor." });
    await route.fulfill({ json: { estimate: plan, unavailable: null, last: { turnNumber: 6,
      plan: { ...plan, recentTurns: [3, 4], ledgerTurns: [1, 2], chronicleTurns: [1, 2] },
      cache: { inputTokens: 4000, cachedInputTokens: 3200, cacheWriteInputTokens: null, reusePercent: 80,
        firstChange: "protectedFacts", elapsedSeconds: 30, comparison: "adjacent_append" } } } });
  });
  await page.getByLabel("Next direction").fill("Visit the harbor.");
  await page.getByLabel("Compare with turn").fill("6");
  await page.getByRole("button", { name: "Preview Story context" }).click();
  const report = page.locator("#story-context-report");
  await expect(report).toContainText("80% reused");
  await expect(report).toContainText("First change in protected facts");
  await expect(report).toContainText("4–5");
  await report.getByText("Estimated tokens by section").first().click();
  await report.getByText("Coverage and omissions").last().click();
  await expect(report.getByText("request limit").last()).toBeVisible();
  expect(await report.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await captureEvidence(page.locator(".chronicle-preview"), { path: `tmp/story-context-${width}.png`, animations: "disabled" });
});

test("Chronicle keeps local rebuild available when an old embedding profile is unavailable", async ({page}) => {
  const {campaign} = await open(page, "chronicle");
  await page.route(`**${campaign}/memory/embedding-config`, route => route.fulfill({json:{
    enabled:true, providerProfileId:"44444444-4444-4444-8444-444444444442", model:"old-text-model"
  }}));
  await page.route(`**${campaign}/memory/metrics`, route => route.fulfill({json:{semanticHealth:{
    status:"provider_unavailable", message:"Select an enabled embedding profile and model. Chronicle is using lexical retrieval."
  }}}));
  await page.reload();
  await expect(page.getByText(/Chronicle is using lexical retrieval/)).toBeVisible();
  await expect(page.locator('button[data-action="reindex-embeddings"]')).toBeDisabled();
  await expect(page.locator('button[data-action="rebuild-memory"]')).toBeEnabled();
});

for (const [name, path, label] of [
  ["rebuild-memory", "memory/reindex", "Chronicle rebuild"],
  ["reindex-embeddings", "memory/embeddings/reindex", "Semantic Retrieval reindex"]
] as const) {
  test(`${label} follows its job to the end and refreshes the metrics`, async ({ page }) => {
    let polls = 0;
    let metricReads = 0;
    const opened = await open(page, "chronicle");
    await page.route(`**${opened.campaign}/memory/embedding-config`, route => route.fulfill({ json: { enabled: true, providerProfileId: "44444444-4444-4444-8444-444444444441", model: "vectors" } }));
    await page.reload();
    await expect(page.locator("#campaign-section")).toHaveAttribute("aria-busy", "false");
    await page.route(`**${opened.campaign}/${path}`, route => route.fulfill({ status: 202, json: { jobId } }));
    await page.route(`**${opened.campaign}/memory/metrics`, route => { metricReads += 1; return route.fulfill({ json: {} }); });
    await page.route(`**/api/v1/jobs/${jobId}`, route => {
      polls += 1;
      return route.fulfill({ json: { id: jobId, status: polls < 2 ? "running" : "completed", progress: { processedParents: polls, totalParents: 2 } } });
    });
    const button = page.locator(`button[data-action="${name}"]`);
    await button.click();
    await expect(page.locator("#campaign-message")).toHaveText(`${label} · Running · 1/2 memories`);
    await expect(button).toBeDisabled();
    await expect(page.locator("#campaign-message")).toContainText(`${label} completed.`);
    await expect(button).toBeEnabled();
    expect({ polls, metricReads }).toEqual({ polls: 2, metricReads: 2 });
  });
}
