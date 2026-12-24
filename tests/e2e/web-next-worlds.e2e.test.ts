import { expect, test, type Locator, type Page } from "@playwright/test";
import { mockAuthoringSession } from "./helpers/authoring-session.js";
import { tick } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });
test.beforeEach(mockAuthoringSession);

const evidence = "test-results/review-assets/web-next-worlds-and-campaigns";
const at = "2026-12-01T10:00:00.000Z", later = "2099-01-01T00:00:00.000Z";
const worldId = "99999999-9999-4999-8999-999999999999", copyId = "99999999-9999-4999-8999-999999999998", jobId = "77777777-7777-4777-8777-777777777777";
const versionId = (number: number) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${number}`;
const sections = "[data-section-index]";
const picture = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='300'%3E%3Crect width='200' height='300' fill='%23456'/%3E%3C/svg%3E";
const person = (id: string, name: string, extra: object = {}) => ({ id, name, characterText: "", campaignUse: "playable", startingCastDefault: true, alwaysInContext: false, rpgStats: [], defaultTriggers: [], source: {}, ...extra });
const version = (number: number, extra: object = {}) => ({
  id: versionId(number), versionNumber: number, sourceHash: null, releaseNotes: "", createdFromRevision: number, publishedAt: at, createdAt: at, deletable: true,
  deletionBlockers: { currentCampaigns: 0, campaignMigrations: 0, campaignTransfers: 0, chronicleMemories: 0, modelChains: 0 }, detachments: { drafts: 0, forks: 0, imports: 0 }, ...extra
});

/** A world on a server that remembers what the page changes. */
async function openWorld(page: Page, { campaigns = 1, characters = [person("ilyra", "Ilyra Venn", { characterText: "Keeper of the mirrors." })] }: { campaigns?: number; characters?: object[] } = {}) {
  const world = {
    id: worldId, title: "Glass Atlas", status: "active", imageUrl: "", forkedFromWorldId: null, forkedFromWorldVersionId: null, createdAt: at, updatedAt: at,
    draftRevision: 4, draftBasedOnWorldVersionId: versionId(2), draftUpdatedAt: at,
    draftContent: {
      schemaVersion: 5, world: { title: "Glass Atlas", genre: "", tone: "", premise: "A city of glass keeps its maps in mirrors.", backgroundStory: "", firstAction: "Step inside.", rules: "" },
      playableCharacters: characters, entities: [{ id: "room", name: "Map room", type: "location", description: "A round hall." }, { id: "sera", name: "Sera Quill", type: "character", description: "Archivist." }],
      relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {}
    } as Record<string, any>,
    versions: [version(1, { releaseNotes: "First release.", deletable: campaigns === 0, deletionBlockers: { currentCampaigns: campaigns, campaignMigrations: 0, campaignTransfers: 0, chronicleMemories: 0, modelChains: 0 } }), version(2)] as Record<string, unknown>[],
    campaigns: Array.from({ length: campaigns }, () => ({ id: versionId(9), title: "The faded mirror", status: "active", activeTurnNumber: 7, updatedAt: at, worldVersionId: versionId(1), worldVersionNumber: 1, selectedCharacterId: "ilyra", selectedCharacterName: "Ilyra Venn", turnControlStyle: "flexible_action" }))
  };
  let shares: Record<string, unknown>[] = [], job: Record<string, unknown> | null = null, looks = 0;
  const sent: { call: string; body: any }[] = [];
  await page.route("**/api/v1/**", (route) => {
    const request = route.request(), { pathname } = new URL(request.url()), path = pathname.replace(`/api/v1/worlds/${worldId}`, "world").replace("/api/v1/", ""), call = `${request.method()} ${path}`;
    const body = request.method() === "GET" ? null : request.postDataJSON() as any, answer = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (body) sent.push({ call, body });
    if (call === "GET world") return answer(world);
    if (call === "PUT world/draft") { world.draftRevision += 1; world.draftContent = body.content; return answer({ worldId, title: body.title, revision: world.draftRevision, content: body.content, updatedAt: at }); }
    if (call === "POST world/publish") { world.versions.push(version(3, { releaseNotes: body.releaseNotes })); return answer({ id: versionId(3), worldId, versionNumber: 3 }, 201); }
    if (call === "PATCH world") { world.status = body.status; return answer({ worldId, status: body.status }); }
    // The server answers a deletion with status 200 and no content.
    if (call === "DELETE world") return route.fulfill({ status: 200, body: "" });
    if (call.startsWith("DELETE world/versions/")) { world.versions = world.versions.filter((item) => !path.endsWith(String(item.id))); shares = shares.filter((item) => !path.endsWith(String(item.worldVersionId))); return route.fulfill({ status: 200, body: "" }); }
    if (call.startsWith("DELETE world/share-links/")) { shares = []; return route.fulfill({ status: 200, body: "" }); }
    if (call === "GET world/share-links") return answer({ shares });
    if (call === "POST world/share-links") { shares = [{ id: "share-1", worldVersionId: body.worldVersionId, expiresAt: later, revokedAt: null, redeemedCount: 0 }]; return answer({ id: "share-1", token: "fixture-token", expiresAt: later }, 201); }
    if (call === "POST world/fork") return answer({ worldId: copyId }, 201);
    if (call === "GET world/export") return route.fulfill({ headers: { "content-disposition": "attachment; filename=glass-atlas.json" }, json: {} });
    if (call === "GET world/cover-job") return answer(job);
    if (call === "PUT world/cover-asset") { world.imageUrl = body.assetId ? picture : ""; return answer({ worldId, assetId: body.assetId, assetUrl: world.imageUrl }); }
    if (call === "POST world/cover") { job = { id: jobId, status: "queued" }; return answer(job, 202); }
    if (call === `GET image-jobs/${jobId}`) return answer(looks++ ? { id: jobId, status: "completed", assetUrl: picture } : { id: jobId, status: "generating", providerProgress: 40 });
    if (path === "assets") return answer({ assets: [{ id: "picture-1", url: picture, title: "Mirror hall", origin: "uploaded", createdAt: at, reuseScope: "private", reviewStatus: "eligible", automaticReuseEnabled: false, favorite: false, metadataRevision: 1 }], nextCursor: null, total: 1, facets: {} });
    if (path.endsWith("/suggest-cast-preview")) return answer({ seeds: ["Orla", "Pike", "Wren"].map((name, index) => ({ seedId: versionId(index + 4), name, role: "Glazier", concept: `${name} mends mirrors.` })) });
    if (path.endsWith("/generate-preview")) return answer({ character: person(body.seed.name.toLowerCase(), body.seed.name, { profile: { identity: { aliases: [] }, story: { role: body.seed.role, background: "Grew up in the glassworks." }, appearance: {}, equipment: {}, unclassifiedNotes: "" } }) });
    if (path === "session" || path.startsWith("authoring")) return route.fallback();
    return answer({}, path.startsWith("providers") ? 200 : 404);
  });
  await page.goto(`/app/worlds/${worldId}`);
  await expect(page.locator(`${sections} [data-section-target="publish"]`)).toBeVisible();
  return { world, sent, calls: (part: string) => sent.filter((item) => item.call.includes(part)).map((item) => item.body) };
}

const section = (page: Page, name: string) => page.locator(`${sections} [data-section-target="${name}"]`).click();
const more = async (page: Page, number: number, item: string) => {
  await page.getByRole("button", { name: `More for version ${number}` }).click();
  await page.locator(`[data-world-version="${number}"]`).getByRole("menuitem", { name: item, exact: true }).click();
};
const confirmTyped = async (dialog: Locator, text: string, button: string) => {
  await expect(dialog.getByRole("button", { name: button, exact: true })).toBeDisabled();
  await dialog.getByRole("textbox").fill(text);
  await dialog.getByRole("button", { name: button, exact: true }).click();
};

test("only the saved draft is published, and a campaign can start from the new version", async ({ page }) => {
  const { calls } = await openWorld(page);
  await page.getByRole("textbox", { name: "Premise" }).fill("A city of glass forgets its maps.");
  await section(page, "publish");
  const publish = page.getByRole("button", { name: "Publish a new version" });
  await expect(publish).toBeDisabled();
  await expect(page.getByText("Save the draft first. Only the saved draft is published.")).toBeVisible();
  await page.locator('[data-action="save-draft"]').click();
  await expect(publish).toBeEnabled();
  await page.getByRole("textbox", { name: "What changed (optional)" }).fill("The maps fade.");
  await publish.click();
  await expect(page.locator('[data-world-version="3"]')).toContainText("The maps fade.");
  await expect(page.locator('[data-world-version="3"]')).toContainText("Latest");
  await expect(page.locator('[data-world-version="1"]')).toContainText("in use by 1 campaign");
  await expect(publish).toBeFocused();
  expect(calls("publish")).toEqual([{ expectedRevision: 5, releaseNotes: "The maps fade." }]);
  await page.getByRole("button", { name: "New campaign from version 3" }).click();
  await expect(page.getByRole("dialog", { name: "New campaign" })).toBeVisible();
});

test("a share link is shown once and can be revoked", async ({ page, context, baseURL }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL! });
  const { calls } = await openWorld(page);
  await section(page, "publish");
  await expect(page.getByText("There are no active share links.")).toBeVisible();
  await more(page, 2, "Create a share link");
  const link = `${baseURL}/api/v1/world-shares/fixture-token`;
  await expect(page.getByRole("textbox", { name: "New share link" })).toHaveValue(link);
  await expect(page.getByRole("button", { name: "Copy link" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  expect(calls("share-links")).toEqual([{ worldVersionId: versionId(2), expiresInSeconds: 604800 }]);
  await page.getByRole("button", { name: /^Revoke the link to Version 2/u }).click();
  await expect(page.getByText("There are no active share links.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "New share link" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "Share links" })).toBeFocused();
});

test("a version is copied, exported and deleted from its menu", async ({ page }) => {
  const { calls } = await openWorld(page);
  await section(page, "publish");
  await page.getByRole("button", { name: "More for version 1" }).click();
  await expect(page.getByRole("menuitem", { name: "Delete version" })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  const file = page.waitForEvent("download");
  await more(page, 2, "Export world file");
  expect((await file).url()).toMatch(new RegExp(`/worlds/${worldId}/export\\?worldVersionId=${versionId(2)}$`, "u"));
  await more(page, 2, "Delete version");
  await confirmTyped(page.getByRole("dialog", { name: "Delete version 2?" }), "Version 2", "Delete version");
  await expect(page.locator('[data-world-version="2"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Published versions" })).toBeFocused();
  await more(page, 1, "Make a copy of this world");
  const copy = page.getByRole("dialog", { name: "Make a copy of this world" }), title = copy.getByRole("textbox", { name: "Title of the copy" });
  await expect(title).toBeFocused();
  await title.fill("Atlas of ice");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/app/worlds/${copyId}$`, "u"));
  expect(calls("fork")).toEqual([{ title: "Atlas of ice", sourceWorldVersionId: versionId(1) }]);
});

test("a world is archived, restored and deleted", async ({ page }) => {
  const { calls } = await openWorld(page, { campaigns: 0 });
  await page.route(/\/api\/v1\/worlds$/u, (route) => route.fulfill({ json: { worlds: [] } }));
  await section(page, "publish");
  const archive = page.locator('[data-action="archive-world"]');
  await archive.click();
  await page.keyboard.press("Escape");
  await expect(archive).toBeFocused();
  await archive.click();
  await page.getByRole("dialog", { name: "Archive this world?" }).getByRole("button", { name: "Archive world", exact: true }).click();
  await expect(page.getByText("Restore the world to publish it.")).toBeVisible();
  await expect(archive).toBeFocused();
  await expect(page.getByRole("button", { name: /^New campaign from version/u })).toHaveCount(0);
  await section(page, "overview");
  await expect(page.getByRole("textbox", { name: "Premise" })).not.toBeEditable();
  await section(page, "publish");
  await page.getByRole("button", { name: "Restore world" }).click();
  await expect(page.getByRole("button", { name: "Publish a new version" })).toBeEnabled();
  expect(calls("PATCH")).toEqual([{ status: "archived" }, { status: "active" }]);
  await page.locator('[data-action="delete-world"]').click();
  await confirmTyped(page.getByRole("dialog", { name: "Delete this world?" }), "Glass Atlas", "Delete world");
  await expect(page).toHaveURL(/\/app\/worlds$/u);
  expect(calls("DELETE world")).toEqual([{ confirmation: "DELETE", expectedTitle: "Glass Atlas" }]);
});

test("a cover is chosen from the library, removed and generated", async ({ page }) => {
  const { calls } = await openWorld(page);
  await section(page, "assets");
  await expect(page.getByText("This world has no cover.")).toBeVisible();
  await page.getByRole("button", { name: "Choose from the image library" }).click();
  const library = page.getByRole("dialog", { name: "Image library" });
  await library.getByRole("button", { name: "Use image" }).click();
  await expect(library).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Current world cover" })).toBeVisible();
  await page.getByRole("button", { name: "Remove cover" }).click();
  await page.getByRole("dialog", { name: "Remove the cover?" }).getByRole("button", { name: "Remove cover", exact: true }).click();
  await expect(page.getByText("This world has no cover.")).toBeVisible();
  await page.getByRole("button", { name: "Generate a cover" }).click();
  await page.getByRole("textbox", { name: "What the cover shows (optional)" }).fill("A tower of mirrors");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page.getByText(/^Generating the cover · 40%/u)).toBeVisible();
  await expect(page.getByText("The new cover is ready. It is also in the image library.")).toBeVisible();
  await expect(page.getByRole("img", { name: "Current world cover" })).toBeVisible();
  expect(calls("cover-asset")).toEqual([{ assetId: "picture-1" }, { assetId: null }]);
  expect(calls("POST world/cover")).toEqual([expect.objectContaining({ prompt: "A tower of mirrors", replace: true })]);
});

test("suggested characters and people among the entities join the cast", async ({ page }) => {
  const { world } = await openWorld(page);
  await section(page, "characters");
  await page.getByRole("button", { name: "Suggest a cast" }).click();
  const suggest = page.getByRole("dialog", { name: "Suggest a cast" });
  await suggest.getByRole("spinbutton", { name: "Number of characters (3 to 8)" }).fill("3");
  await suggest.getByRole("button", { name: "Suggest characters" }).click();
  await expect(suggest.getByRole("checkbox", { name: "Use Orla" })).toBeFocused();
  await tick(suggest.getByRole("checkbox", { name: "Use Pike" }), false);
  await suggest.getByRole("button", { name: "Write the selected characters" }).click();
  await expect(suggest.getByText("Ready to add.")).toHaveCount(2);
  await captureEvidence(page, { path: `${evidence}/suggest-cast.png` });
  await suggest.getByRole("button", { name: "Add to the draft" }).click();
  await suggest.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("dialog", { name: "Discard these suggestions?" }).getByRole("button", { name: "Discard", exact: true }).click();
  await expect(suggest).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Orla" })).toBeFocused();

  await page.getByRole("button", { name: "Make characters of entities" }).click();
  const convert = page.getByRole("dialog", { name: "Make characters of entities" });
  await tick(convert.getByRole("checkbox", { name: "Sera Quill", exact: true }), true);
  await convert.getByRole("button", { name: "Make characters", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sera Quill" })).toBeFocused();
  await page.locator('[data-action="save-draft"]').click();
  await expect.poll(() => world.draftContent.playableCharacters.map((item: { name: string }) => item.name)).toEqual(["Ilyra Venn", "Orla", "Wren", "Sera Quill"]);
  expect(world.draftContent.entities[1].linkedCharacterId).toBe(world.draftContent.playableCharacters[3].id);
});

test("a world without a playable character says so and offers to add one", async ({ page }) => {
  await openWorld(page, { characters: [] });
  await section(page, "publish");
  await expect(page.getByRole("button", { name: "Publish a new version" })).toBeDisabled();
  await section(page, "characters");
  await page.locator('[data-action="add-can-start-as"]').click();
  await expect(page.getByRole("menuitem", { name: "Blank character" })).toBeVisible();
});

test("the sections open with the keyboard", async ({ page }) => {
  await openWorld(page);
  const target = page.getByRole("navigation", { name: "World editor sections" }).getByRole("button", { name: /Publish/u });
  await target.focus();
  await page.keyboard.press("Enter");
  await expect(target).toHaveAttribute("aria-current", /page|true|step/u);
  await expect(page.getByRole("button", { name: "Publish a new version" })).toBeVisible();
  await page.goto("/app/worlds/new");
  const manual = page.getByRole("radio", { name: "Manual" });
  await manual.focus();
  await page.keyboard.press("Space");
  await page.getByRole("button", { name: "Continue manually" }).click();
  const step = page.locator("[data-stage]").first().getByRole("button");
  await step.focus();
  await page.keyboard.press("Space");
  await expect(manual).toBeVisible();
});

for (const width of [1280, 390]) test(`publishing fits at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await openWorld(page);
  await section(page, "publish");
  await more(page, 2, "Create a share link");
  await expect(page.getByRole("textbox", { name: "New share link" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy link" })).toBeFocused();
  // The bar with the state of the draft lies over the end of the page and must not hide the new link.
  await expect.poll(() => page.evaluate(() => {
    const link = document.querySelector(".world-share-new")!.getBoundingClientRect(), bar = document.querySelector(".draft-ledger")!.getBoundingClientRect();
    return link.top >= 0 && link.bottom <= bar.top;
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await captureEvidence(page, { path: `${evidence}/publish-${width}.png`, fullPage: true });
});

test("a new world's cover can be described, and long text leaves the rest of the page in reach", async ({ page }) => {
  await page.goto("/app/worlds/new");
  await page.getByRole("radio", { name: "Manual" }).click();
  await page.getByRole("button", { name: "Continue manually" }).click();
  await page.getByRole("textbox", { name: /^Title/u }).fill("Glass Atlas");
  const premise = page.getByRole("textbox", { name: /^Premise/u });
  await premise.fill("The maps fade.\n".repeat(200));
  expect((await premise.boundingBox())!.height).toBeLessThanOrEqual(page.viewportSize()!.height * 0.71);
  for (const stage of ["canon", "mechanics", "cover"]) {
    await page.locator('[data-action="continue-stage"]').click();
    await expect(page.locator(`[data-stage="${stage}"]`)).toHaveAttribute("aria-current", "step");
  }
  await page.getByRole("radio", { name: "Generate a cover" }).click();
  const description = page.getByRole("textbox", { name: "What the cover shows" });
  await description.fill("A tower of mirrors");
  await expect(description).toHaveValue("A tower of mirrors");
});

test("the library shows archived worlds on request and starts a campaign from a world", async ({ page }) => {
  const entry = (id: string, title: string, status: string, latest: number | null) => ({ id, title, status, imageUrl: "", campaignCount: 0, updatedAt: at, latestVersionId: latest && versionId(latest), latestVersionNumber: latest, latestPreview: null, draftPreview: null });
  await page.route("**/api/v1/world-versions/*/playable-characters", (route) => route.fulfill({ json: { characters: [], startingCastCandidates: [], readiness: { ready: true, issues: [] } } }));
  await page.route(/\/api\/v1\/worlds$/u, (route) => route.fulfill({ json: { worlds: [entry(worldId, "Glass Atlas", "active", 2), entry(copyId, "Old harbor", "archived", 1), entry(jobId, "New idea", "draft", null)] } }));
  await page.goto("/app/worlds");
  const cards = page.locator("#world-grid h3");
  await expect(cards).toHaveText(["Glass Atlas", "New idea"]);
  await expect(page.getByRole("button", { name: "New campaign in New idea" })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Show" }).click();
  await page.getByRole("option", { name: "Archived", exact: true }).click();
  await expect(cards).toHaveText(["Old harbor"]);
  await page.getByRole("combobox", { name: "Show" }).click();
  await page.getByRole("option", { name: "Published", exact: true }).click();
  await page.getByRole("button", { name: "New campaign in Glass Atlas" }).click();
  await expect(page.getByRole("dialog", { name: "New campaign" })).toBeVisible();
});
