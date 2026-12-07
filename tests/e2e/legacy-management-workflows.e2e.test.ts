import { expect, test, type Page, type Request } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

async function openCampaign(page: Page, campaignId: string) {
  await page.goto(`${origin}/nexus/index.html#campaigns`);
  await page.locator(`#campaignList [data-campaign-id="${campaignId}"]`).click();
  await expect(page.locator("#campaignTitle")).toHaveValue("Fixture Campaign 1");
}

async function openImports(page: Page) {
  await installLegacyUiFixture(page, legacyUiFixture({ turnCount: 2, worldCount: 2, campaignCount: 1 }));
  await page.goto(`${origin}/nexus/index.html#imports`);
  // The provider list fills in after the page scripts have attached their listeners.
  await expect(page.locator("#providerSelect option")).toHaveCount(2);
}

test.describe("campaign transfer", () => {
  async function chooseTarget(page: Page, preview: Record<string, unknown>) {
    const fixture = legacyUiFixture({ turnCount: 3, worldCount: 2, campaignCount: 1 });
    const { writes } = await installLegacyUiFixture(page, fixture);
    await page.route("**/transfer-world/preview", async route => {
      writes.push({ method: "POST", path: "preview", body: route.request().postDataJSON() });
      await route.fulfill(json(preview));
    });
    await openCampaign(page, fixture.campaignId);
    await page.locator("#transferCampaign").click();
    const target = fixture.worlds[1]!;
    // The campaign's own world is not a transfer target.
    await expect(page.locator(`#transferTargetWorld option[value="${fixture.worldId}"]`)).toHaveCount(0);
    await page.locator("#transferTargetWorld").selectOption(String(target.id));
    await page.locator("#transferTargetVersion").selectOption(String(target.latestVersionId));
    return { fixture, writes, targetVersionId: String(target.latestVersionId) };
  }

  test("creates an independent copy from the previewed source after warnings are acknowledged", async ({ page }) => {
    const copyId = "10000000-0000-4000-8000-00000000abcd";
    const { fixture, writes, targetVersionId } = await chooseTarget(page, {
      allowed: true, counts: { turns: 3 }, findings: [{ severity: "warning", message: "Two places are missing." }],
      expectedActiveTurnNumber: 3, expectedStateRevision: 7, sourceFingerprint: "fixture-fingerprint"
    });
    await expect(page.locator("#transferPreviewSummary")).toHaveText("Ready to create an independent copy with 3 accepted turns.");
    await expect(page.locator("#transferFindings")).toHaveText("Two places are missing.");
    await expect(page.locator("#confirmTransferCampaign")).toBeDisabled();
    await page.locator("#transferWarningAcknowledgement").check();

    let commit: Request | undefined;
    await page.route("**/transfer-world", async route => {
      commit = route.request();
      fixture.campaigns.push({ ...fixture.campaigns[0]!, id: copyId, title: "Transferred copy" });
      await route.fulfill(json({ targetCampaignId: copyId }));
    });
    await page.locator("#confirmTransferCampaign").click();
    await expect(page.locator("#transferCampaignDialog")).toBeHidden();
    await expect(page.locator("#campaignTitle")).toHaveValue("Transferred copy");
    const choices = {
      targetWorldVersionId: targetVersionId, title: "Fixture Campaign 1 — transferred",
      characterStrategy: "preserve_source", stateStrategy: "preserve", targetDefaultsPolicy: "retain_source"
    };
    expect(writes.filter(write => write.path === "preview").map(write => write.body)).toEqual([choices]);
    expect(commit?.postDataJSON()).toEqual({
      ...choices, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u), expectedActiveTurnNumber: 3,
      expectedStateRevision: 7, sourceFingerprint: "fixture-fingerprint", note: expect.any(String)
    });
  });

  test("cannot be confirmed while a finding blocks it", async ({ page }) => {
    await chooseTarget(page, { allowed: false, findings: [{ severity: "blocking", message: "The character is missing." }, { severity: "warning", message: "Review." }] });
    await expect(page.locator("#transferPreviewSummary")).toHaveText("Transfer blocked by 1 compatibility issue.");
    await expect(page.locator("#transferWarningAcknowledgementField")).toBeHidden();
    await expect(page.locator("#confirmTransferCampaign")).toBeDisabled();
  });

  test("asks for a new preview when the source campaign changed", async ({ page }) => {
    await chooseTarget(page, { allowed: true, findings: [] });
    await page.route("**/transfer-world", route => route.fulfill(json({ error: "conflict", message: "The source changed." }, 409)));
    await page.locator("#confirmTransferCampaign").click();
    await expect(page.locator("#transferPreviewSummary")).toHaveText(/The source changed\..*Preview compatibility again before retrying\./u);
    await expect(page.locator("#confirmTransferCampaign")).toBeDisabled();
    await expect(page.locator("#transferCampaignDialog")).toBeVisible();
  });
});

test.describe("permanent deletion", () => {
  async function openVersion(page: Page, deletion: Record<string, unknown>) {
    const fixture = legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 });
    Object.assign((fixture.worldDetails.get(fixture.worldId)!.versions as Record<string, unknown>[])[0]!, { deletion });
    const { writes } = await installLegacyUiFixture(page, fixture);
    await page.goto(`${origin}/nexus/index.html#world-library?worldId=${fixture.worldId}`);
    await page.locator("#worldVersionSelect").selectOption(fixture.worldVersionId);
    await page.locator("summary", { hasText: "More actions" }).first().click();
    return { fixture, writes };
  }

  test("a world version needs its typed name and reports new dependencies", async ({ page }) => {
    const { fixture } = await openVersion(page, { deletable: true, detachments: { drafts: 1 } });
    let request: Request | undefined;
    await page.route(`**/versions/${fixture.worldVersionId}`, async route => {
      request = route.request();
      await route.fulfill(json({ message: "In use", details: { blockers: { currentCampaigns: 2 } } }, 409));
    });
    await page.locator("#deleteWorldVersion").click();
    await expect(page.locator("#deleteDialogDetails")).toContainText("Synthetic browser fixture");
    await expect(page.locator("#deleteDialogDetails")).toContainText("preserve and detach 1 draft base reference");
    await page.locator("#deleteConfirmationInput").fill("Version 2");
    await expect(page.locator("#confirmDelete")).toBeDisabled();
    await page.locator("#deleteConfirmationInput").fill("Version 1");
    await page.locator("#confirmDelete").click();
    await expect(page.locator("#worldStatus")).toContainText("cannot be deleted because it is linked to 2 current campaigns");
    expect(request?.method()).toBe("DELETE");
    expect(new URL(request!.url()).pathname).toBe(`/api/v1/worlds/${fixture.worldId}/versions/${fixture.worldVersionId}`);
    expect(request?.postDataJSON()).toEqual({ confirmation: "DELETE", expectedVersionNumber: 1 });
  });

  test("a world version in use cannot be deleted and says why", async ({ page }) => {
    await openVersion(page, { deletable: false, blockers: { campaigns: 1 } });
    await expect(page.locator("#deleteWorldVersion")).toBeDisabled();
    await expect(page.locator("#deleteWorldVersion")).toHaveAttribute("title", "Version 1 cannot be deleted because it is linked to 1 campaign.");
  });

  test("a campaign needs its typed title, and cancelling sends nothing", async ({ page }) => {
    const fixture = legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 });
    const { writes } = await installLegacyUiFixture(page, fixture);
    await openCampaign(page, fixture.campaignId);
    await page.locator("#campaignTabUsage").click();
    await page.locator("#deleteCampaign").click();
    await page.locator("#deleteConfirmationInput").fill("Fixture Campaign");
    await expect(page.locator("#confirmDelete")).toBeDisabled();
    await page.locator("#deleteDialog").getByRole("button", { name: "Cancel" }).click();
    await page.locator("#deleteCampaign").click();
    await expect(page.locator("#deleteConfirmationInput")).toHaveValue("");
    expect(writes.filter(write => write.method === "DELETE")).toEqual([]);
    await page.locator("#deleteConfirmationInput").fill("Fixture Campaign 1");
    await page.locator("#confirmDelete").click();
    await expect.poll(() => writes.filter(write => write.method === "DELETE")).toEqual([
      { method: "DELETE", path: `/api/v1/campaigns/${fixture.campaignId}`, body: { confirmation: "DELETE", expectedTitle: "Fixture Campaign 1" } }
    ]);
  });
});

test.describe("Campaign Archive import", () => {
  const archivePreview = {
    previewToken: "fixture-token", destination: { operation: "create_world" },
    world: { title: "<img src=x onerror=alert(1)>", versionNumber: 2 },
    campaign: { title: "Archived campaign", acceptedTurnCount: 12, selectedCharacter: null },
    chronicle: { memoryCount: 4, summaryCount: 1 }, assets: { originalCount: 3, totalBytes: 900 }, warnings: []
  };
  const zip = { name: "backup.zip", mimeType: "application/zip", buffer: Buffer.from("PK synthetic") };

  async function routeArchive(page: Page, commit: { status: number; body: unknown }) {
    const uploads: string[] = [];
    const commits: unknown[] = [];
    await page.route("**/imports/campaign-archive/preview", async route => {
      uploads.push(route.request().headers()["content-type"] ?? "");
      await route.fulfill(json(archivePreview));
    });
    await page.route("**/imports/campaign-archive", async route => {
      commits.push(route.request().postDataJSON());
      await route.fulfill(json(commit.body, commit.status));
    });
    return { uploads, commits };
  }

  test("uploads the file once, then imports by preview token", async ({ page }) => {
    await openImports(page);
    const { uploads, commits } = await routeArchive(page, { status: 200, body: { worldId: "w", campaignId: "c", duplicate: false, stats: { turnCount: 12, memoryCount: 4, assetCount: 3 } } });
    await page.locator("#storyFile").setInputFiles(zip);
    const preview = page.locator("#importPreview");
    await expect(preview).toContainText("12 accepted turns");
    await expect(preview).toContainText("3 original images");
    await expect(preview).toContainText("Provider profiles and credentials are excluded");
    await expect(preview).toContainText("<img src=x onerror=alert(1)>");
    await expect(preview.locator("img")).toHaveCount(0);
    await page.locator("#importStory").click();
    await expect(page.locator("#importStatus")).toContainText("Campaign Archive imported. 12 turns, 4 Chronicle memories, and 3 original images");
    await expect(page.locator("#importStory")).toBeDisabled();
    expect(uploads).toEqual([expect.stringMatching(/^multipart\/form-data/u)]);
    expect(commits).toEqual([{ previewToken: "fixture-token", destination: { kind: "embedded" } }]);
  });

  test("keeps the preview of the file chosen last when an earlier one answers late", async ({ page }) => {
    await openImports(page);
    let answerFirst = () => {};
    const first = new Promise<void>(resolve => { answerFirst = resolve; });
    let count = 0;
    await page.route("**/imports/campaign-archive/preview", async route => {
      const title = count++ ? "Second campaign" : "First campaign";
      if (title === "First campaign") await first;
      await route.fulfill(json({ ...archivePreview, campaign: { ...archivePreview.campaign, title } })).catch(() => {});
    });
    await page.locator("#storyFile").setInputFiles(zip);
    await expect.poll(() => count).toBe(1);
    await page.locator("#storyFile").setInputFiles({ ...zip, name: "second.zip" });
    await expect(page.locator("#importPreview")).toContainText("Second campaign");
    answerFirst();
    await page.waitForTimeout(500);
    await expect(page.locator("#importPreview")).toContainText("Second campaign");
    await expect(page.locator("#importPreview")).not.toContainText("First campaign");
  });

  test("offers another preview of the same file when the preview expired", async ({ page }) => {
    await openImports(page);
    const { uploads } = await routeArchive(page, { status: 409, body: { message: "Expired", details: { code: "archive-preview-stale" } } });
    await page.locator("#storyFile").setInputFiles(zip);
    await page.locator("#importStory").click();
    await expect(page.locator("#importStatus")).toContainText("Your file is still selected");
    await expect(page.locator("#importStory")).toBeDisabled();
    await page.locator("#previewCampaignArchiveAgain").click();
    await expect(page.locator("#importStory")).toBeEnabled();
    await expect(page.locator("#previewCampaignArchiveAgain")).toBeHidden();
    expect(uploads).toHaveLength(2);
  });

  test("attaches to the chosen version and previews again when the destination changes", async ({ page }) => {
    await openImports(page);
    const { uploads, commits } = await routeArchive(page, { status: 200, body: { worldId: "w", campaignId: "c", duplicate: true, stats: { turnCount: 1, memoryCount: 1, assetCount: 0 } } });
    await page.locator("#storyFile").setInputFiles(zip);
    await expect(page.locator("#importStory")).toBeEnabled();
    await page.locator("#campaignImportDestination").selectOption("existing");
    await expect(page.locator("#importStory")).toBeDisabled();
    const world = legacyUiFixture({ turnCount: 2, worldCount: 2, campaignCount: 1 }).worlds[1]!;
    await page.locator("#campaignImportWorld").selectOption(String(world.id));
    await expect(page.locator("#importStory")).toBeEnabled();
    await page.locator("#importStory").click();
    await expect(page.locator("#importStatus")).toContainText("already imported");
    expect(uploads).toHaveLength(2);
    expect(commits).toEqual([{ previewToken: "fixture-token", destination: { kind: "existing_world_version", worldVersionId: String(world.latestVersionId) } }]);
  });

  test("falls back to the story import only when a .story file is not an archive", async ({ page }) => {
    await openImports(page);
    const legacyPreviews: unknown[] = [];
    await page.route("**/imports/campaign-archive/preview", route => route.fulfill(json({ message: "Not recognised", details: { code: "archive-format-unrecognized" } }, 400)));
    await page.route("**/imports/legacy-story/preview", async route => {
      legacyPreviews.push(route.request().postDataJSON());
      await route.fulfill(json({ valid: true, duplicate: false, counts: { turns: 1, estimatedHistoryTokens: 20 }, warnings: [] }));
    });
    const story = { world: { title: "Old world" }, turns: [{ text: "Once" }] };
    await page.locator("#storyFile").setInputFiles({ name: "backup.zip", mimeType: "application/zip", buffer: Buffer.from(JSON.stringify(story)) });
    await expect(page.locator("#importStatus")).toContainText("Not recognised");
    expect(legacyPreviews).toEqual([]);
    await page.locator("#storyFile").setInputFiles({ name: "backup.story", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(story)) });
    await expect(page.locator("#importPreview")).toContainText("New campaign · using embedded world · 1 turns");
    expect(legacyPreviews).toEqual([{ sourceName: "backup.story", story }]);
    await page.locator("#importSourceType").selectOption("campaign_archive");
    await page.locator("#storyFile").setInputFiles({ name: "other.story", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(story)) });
    await expect(page.locator("#importStatus")).toContainText("Campaign Archive imports require a .zip backup.");
    await expect(page.locator("#importStory")).toBeDisabled();
  });
});

test.describe("pasted imports", () => {
  for (const scenario of [
    { kind: "world_json", text: "{\"possibleCharacters\":[]}", sourceName: "infinite-worlds-world-clipboard.json", shows: "all 2 playable characters retained" },
    { kind: "cyoa_json", text: "{\"chapters\":{},\"info\":{}}", sourceName: "cyoa-story-clipboard.json", shows: "2 branch choices detected" },
    { kind: "story_text", text: "Turn 1. The rain stops.", sourceName: "infinite-worlds-story-clipboard.txt", shows: "story history only · 5 turns" }
  ]) {
    test(`${scenario.kind} is previewed by the server and then imported`, async ({ page }) => {
      await openImports(page);
      const sent: Record<string, unknown>[] = [];
      await page.route("**/imports/infinite-worlds/preview", async route => {
        sent.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.fulfill(json({
          kind: scenario.kind, valid: true, duplicate: false, warnings: [], selectedCharacterId: "a", characters: [{ id: "a", name: "Ash" }, { id: "b", name: "Bea" }],
          counts: { entities: 1, triggers: 1, turns: 5, topLevelTitle: "Start", layer1ChaptersCount: 2, characterTarget: "3-4 characters" }
        }));
      });
      await page.route("**/imports/infinite-worlds", async route => {
        sent.push(route.request().postDataJSON() as Record<string, unknown>);
        await route.fulfill(json({ kind: scenario.kind === "story_text" ? "campaign" : "world", worldId: "w", campaignId: "c", duplicate: false, stats: { turnCount: 5, memoryCount: 5 } }));
      });
      await page.locator("#openClipboardImport").click();
      await page.locator("#validateClipboardImport").click();
      await expect(page.locator("#clipboardImportStatus")).toContainText("Paste the complete exported content");
      await page.locator("#clipboardImportKind").selectOption(scenario.kind);
      await page.locator("#clipboardImportText").fill(scenario.text);
      await page.locator("#validateClipboardImport").click();
      await expect(page.locator("#clipboardImportDialog")).toBeHidden();
      await expect(page.locator("#importPreview")).toContainText(scenario.shows);
      // World formats keep every character, so only a story asks which character it belongs to.
      await expect(page.locator("#infiniteWorldsCharacterField")).toBeVisible({ visible: scenario.kind === "story_text" });
      await page.locator("#importStory").click();
      await expect(page.locator("#importStatus")).toHaveClass(/success/u);
      await expect.poll(() => sent.length).toBe(2);
      for (const body of sent) expect(body).toMatchObject({ sourceName: scenario.sourceName, sourceKind: scenario.kind, sourceText: scenario.text });
      expect(sent[1]!.selectedCharacterId).toBe(scenario.kind === "story_text" ? "a" : undefined);
    });
  }

  test("a .story paste needs both a world and turns", async ({ page }) => {
    await openImports(page);
    await page.locator("#openClipboardImport").click();
    await page.locator("#clipboardImportKind").selectOption("campaign_json");
    await page.locator("#clipboardImportText").fill("{\"world\":{}}");
    await page.locator("#validateClipboardImport").click();
    await expect(page.locator("#clipboardImportStatus")).toContainText("must contain both world details and a turns array");
    await expect(page.locator("#clipboardImportDialog")).toBeVisible();
    await expect(page.locator("#importStory")).toBeDisabled();
  });
});

test.describe("reported costs", () => {
  test("campaign and dashboard totals show only charges that providers reported", async ({ page }) => {
    const fixture = legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 });
    await installLegacyUiFixture(page, fixture);
    await page.route("**/dashboard/stats", route => route.fulfill(json({
      ...fixture.dashboardStats, providerCosts: { hasReportedCosts: true, totals: [
        { currency: "USD", amount: 1.25, category: "story", providerName: "Text host" }, { currency: "USD", amount: 0.5, category: "image", providerName: "Image host" }
      ] }
    })));
    await page.route("**/cost-summary", route => route.fulfill(json({
      hasReportedCosts: true, totals: [{ currency: "USD", amount: 2, byCategory: { story: 1.25, image: 0.5, memory: 0.15 }, historicalAndUnattributedOperations: 0.1 }]
    })));
    await page.goto(`${origin}/nexus/index.html#dashboard`);
    await expect(page.locator("#statCost")).toHaveText(/^\$1\.750?0?$/u);
    await expect(page.locator("#statCostProviders")).toHaveText(/Text · Text host: \$1\.25.* · Image · Image host: \$0\.50/u);
    await openCampaign(page, fixture.campaignId);
    await page.locator("#campaignTabUsage").click();
    const metrics = page.locator("#campaignCostMetrics .cost-metric");
    await expect(metrics).toHaveText([/\$2\.00.*campaign total/u, /\$1\.25.*text generation/u, /\$0\.50.*image generation/u, /\$0\.15.*Semantic retrieval/u, /\$0\.10.*historical & unattributed/u]);
  });

  test("missing cost reports are not shown as zero", async ({ page }) => {
    const fixture = legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 });
    await installLegacyUiFixture(page, fixture);
    await page.goto(`${origin}/nexus/index.html#dashboard`);
    await expect(page.locator("#statCost")).toHaveText("Not reported");
    await openCampaign(page, fixture.campaignId);
    await page.locator("#campaignTabUsage").click();
    await expect(page.locator("#campaignCostMessage")).toContainText("not recorded as zero-cost calls");
    await expect(page.locator("#campaignCostMetrics")).toBeEmpty();
  });
});

test.describe("Story exports", () => {
  async function openStory(page: Page) {
    const fixture = legacyUiFixture({ turnCount: 2, worldCount: 1, campaignCount: 1 });
    Object.assign(fixture.turns[1]!, {
      narration: "The gate opens. <script>window.parent.exportScriptRan = true</script>",
      action: "Say <b>hello</b>", reportedCost: { amount: "0.0123", currency: "USD", byCategory: { story: "0.01", image: "0.0023", memory: "0" } }
    });
    await installLegacyUiFixture(page, fixture);
    const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
    await page.route(`**/story/${fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(`${origin}/story/${fixture.campaignId}`);
    await expect(page.locator("#storySyncStatus")).toHaveText("Story synced");
    return fixture;
  }

  test("an accepted turn shows markup in its narration as text", async ({ page }) => {
    await openStory(page);
    const narration = page.locator(".narration", { hasText: "The gate opens." });
    await expect(narration).toContainText("<script>window.parent.exportScriptRan = true</script>");
    await expect(narration.locator("script")).toHaveCount(0);
  });

  test("a turn shows the cost its provider reported", async ({ page }) => {
    await openStory(page);
    await expect(page.locator(".turn-cost-pill")).toHaveText(["$0.0123"]);
    await expect(page.locator(".turn-cost-pill")).toHaveAttribute("title", "Provider-reported generation cost: $0.0123 · Story: $0.0100 · Images: $0.0023");
  });

  for (const [button, format, filename] of [["#btnExportMarkdown", "markdown", "fixture.md"], ["#btnExportHtml", "html", "fixture.html"]] as const) {
    test(`${format} downloads the server's readable copy under its name`, async ({ page }) => {
      const fixture = await openStory(page);
      const requested: string[] = [];
      await page.route("**/readable-export?**", async route => {
        requested.push(new URL(route.request().url()).pathname + new URL(route.request().url()).search);
        await route.fulfill({ status: 200, headers: { "content-disposition": `attachment; filename="${filename}"` }, body: `${format} body` });
      });
      await page.locator('[aria-controls="storyExportMenu"]').click();
      const downloading = page.waitForEvent("download");
      await page.locator(button).click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(filename);
      expect(await readFile(await download.path(), "utf8")).toBe(`${format} body`);
      expect(requested).toEqual([`/api/v1/campaigns/${fixture.campaignId}/readable-export?format=${format}`]);
    });
  }

  test("PDF opens a printable page with every turn and no story markup that can run", async ({ page, context }) => {
    await context.addInitScript(() => { window.print = () => { document.documentElement.dataset.printed = "yes"; }; });
    await openStory(page);
    await page.locator('[aria-controls="storyExportMenu"]').click();
    const opening = page.waitForEvent("popup");
    await page.locator("#btnExportPdf").click();
    const popup = await opening;
    await expect(popup.locator("section.turn")).toHaveCount(2);
    await expect(page.locator(".toast", { hasText: "Print dialog opened" })).toBeVisible();
    await expect(popup.locator("h1")).toHaveText("Fixture Campaign 1");
    await expect(popup.locator("section.turn h2").nth(1)).toHaveText("Turn 2: Say <b>hello</b>");
    await expect(popup.locator("section.turn").nth(1)).toContainText("The gate opens.");
    await expect(popup.locator("script")).toHaveCount(0);
    expect(await popup.evaluate(() => window.opener)).toBeNull();
  });
});

test("clicking elsewhere closes the Setup menu", async ({ page }) => {
  await openImports(page);
  await page.locator("#navSetup").click();
  await expect(page.locator("#nexusSetupMenu")).toBeVisible();
  await expect(page.locator("#navSetup")).toHaveAttribute("aria-expanded", "true");
  await page.mouse.click(5, 600);
  await expect(page.locator("#nexusSetupMenu")).toBeHidden();
  await expect(page.locator("#navSetup")).toHaveAttribute("aria-expanded", "false");
});

test("Load story opens the selected campaign", async ({ page }) => {
  const fixture = legacyUiFixture({ turnCount: 2, worldCount: 1, campaignCount: 2 });
  await installLegacyUiFixture(page, fixture);
  await page.route("**/story/*", route => route.fulfill({ contentType: "text/html", body: "<h1>Story</h1>" }));
  await openCampaign(page, fixture.campaignId);
  await page.locator("#loadCampaign").click();
  await expect(page).toHaveURL(`${origin}/story/${fixture.campaignId}`);
});

test.describe("world editing", () => {
  const image = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

  async function openDraft(page: Page, prepare: (fixture: ReturnType<typeof legacyUiFixture>) => void | Promise<void> = () => {}) {
    const fixture = legacyUiFixture({ turnCount: 1, worldCount: 1, campaignCount: 1 });
    const { writes } = await installLegacyUiFixture(page, fixture);
    await prepare(fixture);
    await page.goto(`${origin}/nexus/index.html#world-library?worldId=${fixture.worldId}`);
    await page.locator("#editWorldDraft").click();
    await expect(page.locator("#worldAuthorDialog")).toBeVisible();
    return { fixture, writes };
  }

  test("a cover can be chosen from the image library", async ({ page }) => {
    const { fixture, writes } = await openDraft(page);
    await page.route("**/api/v1/assets?**", route => route.fulfill(json({ total: 1, nextCursor: null, facets: {}, assets: [
      { id: "cover-1", title: "Harbor at dusk", url: image, thumbnailUrl: image, alt: "", origin: "generated", createdAt: "2026-10-03T12:00:00.000Z" }
    ] })));
    await page.locator("#worldCoverOptions summary").click();
    await page.locator("#worldCoverLibraryMode").check();
    await page.locator("#chooseWorldCover").click();
    await page.locator("#assetLibraryGrid .asset-library-item", { hasText: "Harbor at dusk" }).getByRole("button", { name: "Use image" }).click();
    await expect(page.locator("#worldCoverStatus")).toHaveText("Selected retained image: Harbor at dusk.");
    await page.locator("#saveWorldDraft").click();
    await expect.poll(() => writes.filter(write => write.path.endsWith("/cover-asset"))).toEqual([
      { method: "PUT", path: `/api/v1/worlds/${fixture.worldId}/cover-asset`, body: { assetId: "cover-1" } }
    ]);
  });

  test("saving an older world drops its single-character field", async ({ page }) => {
    const { writes } = await openDraft(page, fixture => {
      const draft = fixture.worldDetails.get(fixture.worldId)!.draftContent as { world: Record<string, unknown> };
      draft.world.character = "A retired single-character description.";
    });
    await page.locator("#worldTitle").fill("Renamed world");
    await page.locator("#saveWorldDraft").click();
    await expect.poll(() => writes.filter(write => write.path.endsWith("/draft")).length).toBe(1);
    const { content } = writes.find(write => write.path.endsWith("/draft"))!.body as { content: { world: Record<string, unknown> } };
    expect(content.world).toMatchObject({ title: "Renamed world", genre: "Quiet mystery" });
    expect(content.world).not.toHaveProperty("character");
  });

  test("a cover that finishes after it was replaced does not come back", async ({ page }) => {
    let finish = () => {};
    let removed = false;
    const { writes } = await openDraft(page, async fixture => {
      const job = { id: "cover-job", status: "generating", worldId: fixture.worldId };
      const finished = new Promise<void>(resolve => { finish = resolve; });
      await page.route("**/cover-job", route => route.fulfill(json(removed ? null : job)));
      await page.route("**/image-jobs/cover-job", async route => { await finished; await route.fulfill(json({ ...job, status: "completed", assetUrl: "/late-cover.png" })); });
    });
    await page.locator("#worldCoverOptions summary").click();
    await page.locator('input[name="worldCoverMode"][value="remove"]').check();
    removed = true;
    await page.locator("#saveWorldDraft").click();
    await expect(page.locator("#worldAuthorDialog")).toBeHidden();
    await expect.poll(() => writes.some(write => write.path.endsWith("/cover-asset"))).toBe(true);
    const answered = page.waitForResponse("**/image-jobs/cover-job");
    finish();
    await answered;
    await page.waitForTimeout(250);
    expect(await page.locator("#worldManagementCarousel").innerHTML()).not.toContain("late-cover");
  });
});

test("campaigns stack above their settings on narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = legacyUiFixture({ turnCount: 2, worldCount: 1, campaignCount: 2 });
  await installLegacyUiFixture(page, fixture);
  await openCampaign(page, fixture.campaignId);
  for (const selector of [".campaign-management-workspace", ".campaign-settings-shell"]) {
    const columns = await page.locator(selector).evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length);
    expect(columns, selector).toBe(1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  // The campaign list moves above the settings earlier, before the two columns become too narrow.
  await page.setViewportSize({ width: 1100, height: 844 });
  await expect.poll(async () => {
    const list = await page.locator("#campaignList").boundingBox();
    const settings = await page.locator(".campaign-settings-shell").boundingBox();
    return list!.y + list!.height <= settings!.y;
  }).toBe(true);
});
