import { expect, test, type Page } from "@playwright/test";
import { chooseOption, chosenValue } from "./helpers/controls.js";
import { webNextStory } from "./helpers/web-next-story.js";

// The other point-of-view journeys answer from a fixture. This one plays a switch, a replacement and an undo against a real server and database.
const storytellerCampaignId = process.env.IQ_UI_TEST_STORYTELLER_CAMPAIGN_ID!;
const clients = {
  legacy: { path: "/story/", draft: "#freeAction", submit: "#btnTakeAction" },
  "web-next": { path: "/app/story/", draft: webNextStory.draft, submit: webNextStory.submit }
} as const;

type Client = keyof typeof clients;
type Turn = { id: string; turnNumber: number; pointOfViewCharacterId: string | null };
type Cast = { revision: number; boundary: unknown };
type Selection = { available: boolean; startingCharacterId: string; selectedCharacterId: string; candidates: Array<{ characterId: string }> };

async function call<T>(page: Page, method: "GET" | "POST" | "PUT" | "PATCH", path: string, data?: unknown): Promise<T> {
  const response = await page.request.fetch(path, { method, ...(data === undefined ? {} : { data }) });
  if (!response.ok()) throw new Error(`${method} ${path} returned ${response.status()}: ${await response.text()}`);
  return await response.json() as T;
}

/** A branch of the Storyteller campaign, with Story Memory on and Sera available as point of view. */
async function prepare(page: Page) {
  const branch = await call<{ id: string }>(page, "POST", `/api/v1/campaigns/${storytellerCampaignId}/branch`, { targetTurnNumber: 1 });
  const base = `/api/v1/campaigns/${branch.id}`;
  await call(page, "PUT", `${base}/story-memory`, { level: "standard" });
  const write = async () => {
    const cast = await call<Cast>(page, "GET", `${base}/cast`);
    return { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: crypto.randomUUID() };
  };
  await call(page, "POST", `${base}/cast`, { ...await write(), name: "Sera", aliases: [], profile: {} });
  const people = await call<{ characters: Array<{ id: string; name: string; revision: number }> }>(page, "GET", `${base}/cast`);
  const sera = people.characters.find((person) => person.name === "Sera")!;
  await call(page, "PATCH", `${base}/cast/${sera.id}`, { ...await write(), expectedCharacterRevision: sera.revision, pointOfViewEligible: true });
  const selection = await call<Selection>(page, "GET", `${base}/cast/point-of-view`);
  expect(selection.available).toBe(true);
  expect(selection.candidates.map((person) => person.characterId)).toContain(sera.id);
  return { base, campaignId: branch.id, sera: sera.id, starting: selection.startingCharacterId };
}

async function replaceLatest(page: Page, client: Client): Promise<void> {
  if (client === "legacy") {
    await page.locator("details[data-story-more] > summary").click();
    await page.locator("#btnRetry").click();
    await page.locator("#retryPromptEditor").fill("She waits for the signal instead.");
    await page.locator("#btnRetryPromptSubmit").click();
    return;
  }
  await page.locator(webNextStory.retry).click();
  await page.locator("[data-retry-action] textarea").fill("She waits for the signal instead.");
  await page.locator("[data-action='regenerate-turn'] button").click();
}

async function undoLatest(page: Page, client: Client): Promise<void> {
  if (client === "legacy" && !await page.locator("#btnUndo").isVisible()) await page.locator("details[data-story-more] > summary").click();
  if (client === "legacy") page.once("dialog", (dialog) => void dialog.accept());
  await page.locator(client === "legacy" ? "#btnUndo" : "[data-action='undo-latest']").click();
  if (client === "web-next") await page.locator("dialog.confirm-action").getByRole("button", { name: "Undo turn", exact: true }).click();
}

for (const client of Object.keys(clients) as Client[]) {
  test(`${client} records who led each turn through a switch, a replacement and an undo`, async ({ page }) => {
    test.setTimeout(120_000);
    const ui = clients[client], { base, campaignId, sera, starting } = await prepare(page);
    const selector = page.getByRole("combobox", { name: "Point of view" });
    const latest = async () => (await call<{ turns: Turn[] }>(page, "GET", `${base}/turns`)).turns.at(-1)!;
    const play = async (direction: string, turnNumber: number) => {
      await page.locator(ui.draft).fill(direction);
      await page.locator(ui.submit).click();
      await expect.poll(async () => (await latest()).turnNumber, { timeout: 30_000 }).toBe(turnNumber);
      await expect(selector).toBeEnabled({ timeout: 30_000 });
    };

    await page.goto(`${ui.path}${campaignId}`);
    await expect.poll(() => chosenValue(selector)).toBe(starting);
    await chooseOption(selector, sera);
    await play("She climbs the stairs.", 2);
    expect((await latest()).pointOfViewCharacterId).toBe(sera);
    await expect.poll(() => chosenValue(selector)).toBe(sera);

    // A replacement keeps the character of the turn it replaces.
    const replaced = (await latest()).id;
    await replaceLatest(page, client);
    await expect.poll(async () => (await latest()).id, { timeout: 30_000 }).not.toBe(replaced);
    expect(await latest()).toMatchObject({ turnNumber: 2, pointOfViewCharacterId: sera });
    await expect(selector).toBeEnabled({ timeout: 30_000 });
    await expect.poll(() => chosenValue(selector)).toBe(sera);

    await chooseOption(selector, starting);
    await play("The traveler studies the map.", 3);
    expect((await latest()).pointOfViewCharacterId).toBe(starting);
    await expect.poll(() => chosenValue(selector)).toBe(starting);

    // Undo returns to the turn Sera led, so the next turn follows Sera again.
    await undoLatest(page, client);
    await expect.poll(async () => (await latest()).turnNumber, { timeout: 30_000 }).toBe(2);
    await expect.poll(() => chosenValue(selector)).toBe(sera);
    await page.reload();
    await expect.poll(() => chosenValue(selector)).toBe(sera);
  });
}
