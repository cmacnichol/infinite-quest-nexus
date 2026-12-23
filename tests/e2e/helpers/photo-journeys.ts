import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { openCard, routeCharactersApi } from "./campaign-characters-fixture.js";
import { captureEvidence } from "./evidence.js";
import { createPhotoServer, libraryAssetId, photoFile, routePictures } from "./photo-server.js";
import { chooseOption } from "./controls.js";

export type PhotoHost = {
  name: string;
  /** Opens the story of a Storyteller campaign. */
  load(page: Page): Promise<void>;
  characters(page: Page): Locator;
  /** Opens the world's draft and shows Ilyra, with the place that holds the photo control. */
  openWorldCharacter(page: Page, worldId: string): Promise<Locator>;
  /** Changes Ilyra's role and saves the draft. */
  saveWorld(page: Page, role: string): Promise<void>;
  worldRow(page: Page): Locator;
};

const button = (scope: Locator | Page, name: string) => scope.getByRole("button", { name, exact: true });
const photoOf = (scope: Locator) => scope.locator(".character-photo");
const shown = (scope: Locator) => photoOf(scope).locator(".character-photo-frame img");
const upload = (scope: Locator, name?: string) => photoOf(scope).locator("input[type=file]").setInputFiles(photoFile(name));
const worldId = "99999999-9999-4999-8999-999999999999";

async function routeLibrary(page: Page) {
  await routePictures(page);
  for (const [file, contentType] of [["image-library-browser.js", "text/javascript"], ["image-library-browser.css", "text/css"]] as const)
    await page.route(`**/nexus/${file}*`, async (route) => route.fulfill({ contentType, body: await readFile(`apps/web/public/${file}`, "utf8") }));
}

/** One world draft with a saved character. It refuses a revision that is not the latest, as the server does. */
async function routeWorld(page: Page) {
  const at = "2026-12-01T10:00:00.000Z", photos = createPhotoServer({ provider: true }), saves: any[] = [], conflicts: string[] = [];
  const character: Record<string, unknown> = { id: "ilyra", name: "Ilyra", characterText: "", campaignUse: "playable", rpgStats: [], defaultTriggers: [], source: {}, profile: { story: { role: "Guide" }, identity: {}, appearance: { hair: "Red" }, unclassifiedNotes: "" } };
  const world = { id: worldId, title: "Glass Atlas", status: "draft", imageUrl: "", forkedFromWorldId: null, forkedFromWorldVersionId: null, createdAt: at, updatedAt: at, draftRevision: 4, draftBasedOnWorldVersionId: null, draftUpdatedAt: at, versions: [], campaigns: [],
    draftContent: { schemaVersion: 5, world: { title: "Glass Atlas", genre: "", tone: "", premise: "A drowned map.", backgroundStory: "", firstAction: "", rules: "" }, playableCharacters: [character], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {} } as any };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method(), photo = path.split(`/worlds/${worldId}/characters/ilyra/`)[1];
    if (photo) {
      const answer = photos.answer(method, photo, request);
      if (answer.changed) {
        const held = photo === "photo/upload" ? Number(/name="expectedRevision"\r\n\r\n(\d+)/u.exec(request.postDataBuffer()!.toString("latin1"))![1]) : request.postDataJSON().expectedRevision;
        if (held !== world.draftRevision) conflicts.push(`${method} ${photo}: ${held}`);
        world.draftRevision++;
        const entry = world.draftContent.playableCharacters[0]; if (photos.current) entry.photoAssetId = photos.current.assetId; else delete entry.photoAssetId;
        return route.fulfill({ status: answer.status, json: { photoAssetId: photos.current?.assetId ?? null, draftRevision: world.draftRevision } });
      }
      return route.fulfill({ status: answer.status, json: answer.json });
    }
    if (path === `/api/v1/worlds/${worldId}/draft`) {
      const body = request.postDataJSON(); saves.push(body);
      if (body.expectedRevision !== world.draftRevision) { conflicts.push(`draft: ${body.expectedRevision}`); return route.fulfill({ status: 409, json: { message: "conflict" } }); }
      world.draftRevision++; world.draftContent = body.content;
      return route.fulfill({ json: { worldId, title: world.title, revision: world.draftRevision, content: world.draftContent, updatedAt: at } });
    }
    if (path === `/api/v1/worlds/${worldId}`) return route.fulfill({ json: world });
    if (path === "/api/v1/worlds") return route.fulfill({ json: { worlds: [{ ...world, versionCount: 0, campaignCount: 0, latestPreview: world.draftContent.world }] } });
    if (path === "/api/v1/session") return route.fallback();
    return route.fulfill({ json: { campaigns: [], providers: [], jobs: [] } });
  });
  await routeLibrary(page);
  return { photos, saves, conflicts, world };
}

export function photoJourneys(host: PhotoHost) {
  async function open(page: Page, options: { imageProvider?: boolean } = {}) {
    const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
    const api = await routeCharactersApi(page, "flexible_scene", options); await routeLibrary(page);
    api.characters[Object.values(api.characters).find((person) => person.name === "Mara")!.id].pointOfViewEligible = true;
    await host.load(page); await host.characters(page).click();
    const dialog = page.locator("#campaignCastDialog"); await expect(dialog.locator(".cast-roster-card").first()).toBeVisible();
    return { ...api, dialog, errors };
  }

  test(`${host.name}: a photo is uploaded, replaced, brought back and removed`, async ({ page }, info) => {
    const { dialog, characters, errors } = await open(page), mara = Object.values(characters).find((person) => person.name === "Mara")!;
    await openCard(dialog, "discovered");
    await expect(photoOf(dialog)).toContainText("M"); await expect(shown(dialog)).toHaveCount(0); await expect(button(photoOf(dialog), "Remove photo")).toBeHidden();
    await upload(dialog); await expect(photoOf(dialog).getByRole("status")).toHaveText("Photo saved.");
    await expect(shown(dialog)).toHaveAttribute("alt", "Reference photo of Mara"); const first = mara.photo.assetId as string;
    await expect(dialog.locator(".character-page .character-avatar img").first()).toHaveAttribute("src", `/api/v1/assets/${first}/thumbnail`);
    await upload(dialog, "second.png"); await expect(photoOf(dialog).getByText("Earlier photos (1)")).toBeVisible(); expect(mara.photo.assetId).not.toBe(first);
    await photoOf(dialog).locator("summary").click(); await photoOf(dialog).getByRole("button", { name: /^Use the photo from/u }).click();
    await expect(photoOf(dialog).getByRole("status")).toHaveText("Photo changed."); expect(mara.photo.assetId).toBe(first);
    await captureEvidence(page, { path: info.outputPath(`${host.name}-photo.png`) });
    // The card, and the selector on the Story page after the panel closes.
    await button(dialog, "Back to characters").click();
    await expect(dialog.locator(`.cast-roster-card[data-character-id="${mara.id}"] .character-avatar img`)).toHaveAttribute("src", `/api/v1/assets/${first}/thumbnail`);
    await button(dialog, "Close").first().click(); await chooseOption(page.locator("#pointOfViewSelect"), mara.id);
    await expect(page.locator(".point-of-view-initials img")).toHaveAttribute("src", `/api/v1/assets/${first}/thumbnail`);
    await host.characters(page).click(); await openCard(dialog, "discovered"); await button(photoOf(dialog), "Remove photo").click();
    await expect(photoOf(dialog).getByRole("status")).toContainText("Photo removed."); await expect(shown(dialog)).toHaveCount(0); expect(mara.photo).toBeUndefined(); expect(errors).toEqual([]);
  });

  test(`${host.name}: a picture from the library, and Generate without an image provider`, async ({ page }, info) => {
    const { dialog, characters, errors } = await open(page); await openCard(dialog, "added");
    await expect(button(photoOf(dialog), "Generate")).toBeDisabled(); await expect(photoOf(dialog)).toContainText("Set up an image provider in Settings to generate photos.");
    await button(photoOf(dialog), "Choose from library").click();
    const library = page.getByRole("dialog", { name: "Image library", exact: true }); await expect(library.locator(".asset-library-item, .image-library-item")).toHaveCount(1); await captureEvidence(page, { path: info.outputPath(`${host.name}-library.png`) });
    await library.getByRole("button", { name: "Use image", exact: true }).click();
    await expect(library).toBeHidden(); await expect(shown(dialog)).toHaveAttribute("src", `/api/v1/assets/${libraryAssetId}`);
    expect(Object.values(characters).find((person) => person.name === "Tobin")!.photo.assetId).toBe(libraryAssetId); expect(errors).toEqual([]);
  });

  test(`${host.name}: a generated photo and Auto photo on a phone`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog, characters, photos, writes, errors } = await open(page, { imageProvider: true }), mara = Object.values(characters).find((person) => person.name === "Mara")!;
    await openCard(dialog, "discovered"); await button(photoOf(dialog), "Generate").click(); await expect(button(photoOf(dialog), "Generating…")).toBeDisabled();
    photos[mara.id]!.finish("dddddddd-0000-4000-8000-000000000002", true); await expect(photoOf(dialog).getByRole("status")).toHaveText("The picture is ready."); await expect(shown(dialog)).toHaveCount(1);
    for (const control of await photoOf(dialog).locator("button:visible, label:visible, summary:visible").all()) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await expect(dialog.getByRole("checkbox", { name: "Auto photo", exact: true })).not.toBeChecked();
    expect(writes.filter((write) => write.path.endsWith("/photo/generate"))).toHaveLength(1);
    await captureEvidence(page, { path: info.outputPath(`${host.name}-photo-390.png`) }); expect(errors).toEqual([]);
  });

  test(`${host.name}: a world character's photo and the draft's other changes are both kept`, async ({ page }, info) => {
    const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
    const { photos, saves, conflicts, world } = await routeWorld(page), editor = await host.openWorldCharacter(page, worldId);
    await upload(editor); await expect(photoOf(editor).getByRole("status")).toHaveText("Photo saved."); await expect(shown(editor)).toHaveCount(1);
    await photoOf(editor).scrollIntoViewIfNeeded(); await captureEvidence(page, { path: info.outputPath(`${host.name}-world-photo.png`) });
    const assetId = photos.current!.assetId; expect(world.draftRevision).toBe(5); await host.saveWorld(page, "Cartographer"); await expect.poll(() => saves.length).toBe(1);
    expect(saves[0].expectedRevision).toBe(5); expect(saves[0].content.playableCharacters[0]).toMatchObject({ photoAssetId: assetId, profile: { story: { role: "Cartographer" } } });
    await host.openWorldCharacter(page, worldId); await expect(host.worldRow(page).locator("img")).toHaveAttribute("src", `/api/v1/assets/${assetId}/thumbnail`);
    expect(conflicts).toEqual([]); expect(errors).toEqual([]);
  });
}
